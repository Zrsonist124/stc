'use strict';
// Sentence vectors for the excerpt search, when something can make them.
//
// retrieval.cjs matches the words the reader used. That is why it is free and why it misses the
// case the reader keeps reporting: the detail is there, it was said in other words, and twenty
// turns later the words are gone. Two grams cannot bridge that; a sentence vector can.
//
// Three things shape this file.
//
// It is optional. The model may be absent (not shipped, not downloaded yet, pruned from memory),
// the provider may be unconfigured, the reader may have turned vectors off. Every entry point
// here answers "nothing" instead of throwing, and the caller keeps its lexical ranking.
//
// It is bounded. This runs inside the request that is about to go to the model, so a slow answer
// is worse than no answer. Each call gets a deadline and returns whatever finished inside it;
// vectors are cached by sentence text, so after the first generation in a chat only the question
// itself still costs a pass.
//
// It has two sources with the same shape. The bundled model is reached over loopback because
// Node on Android has no ONNX runtime; the reader's own OpenAI-compatible service is reached by
// URL. Both answer "a vector per text", so the ranking code never learns which one ran.

const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const coreOpts = require('./core-opts.cjs');
const tavernEndpoint = require('./tavern-endpoint.cjs');

const LOCAL_HOST = '127.0.0.1';
// Fixed on the device — the Kotlin listener and this client are the same build. Read per call
// rather than captured, so a test can point one case at its own listener without disturbing the
// others, and so nothing in the engine has to know the number twice.
const LOCAL_PORT = 8129;
const LOCAL_PORT_ENV = 'STCTRL_MEMORY_EMBEDDING_PORT';
// Long enough for the first chunk of a cold chat, short enough that a stalled probe does not
// add a visible pause to every generation.
const PROBE_TIMEOUT_MS = 250;
const DEFAULT_DEADLINE_MS = 900;
// One question plus a dozen turns is about 1.5 KB of text; the model answers in tens of KB.
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
// Entries are sentences now, not floors: one long chat is several thousand of them, and a ceiling
// sized for floors would evict the head of a chat while its tail was still being filled.
const CACHE_LIMIT = 16384;

// How many texts go into one request. The bundled model answers on one core and gains nothing from
// a larger batch: it finishes the same number per second and the first chunk only arrives later.
// A service is the opposite — every call pays a round trip, and its own limit is nearer a hundred,
// so eight would spend a chat's corpus on a thousand requests instead of a hundred and fifty.
const LOCAL_CHUNK = 8;
const REMOTE_CHUNK = 64;
const PROBE_TTL_MS = 30000;
// A probe that failed is retried sooner than one that succeeded: the model is loaded in the
// background at startup and a server that was not up a second ago may well be up now.
const PROBE_FAIL_TTL_MS = 5000;

// The band this model actually separates things on, measured rather than assumed.
//
// On a real chat (204 turns, bge-small-zh-v1.5 quantized) a question compared against random
// turns sat at a mean of 0.338, p90 0.415, p99 0.467; the turns that really answered six
// hand-written paraphrase questions sat at 0.518-0.562. The usable band is therefore narrow and
// high: below the p90 nothing means anything, and 0.60 is already an unusually close match.
//
// Mapping that band to 0..1 is what makes a single weight for "semantic" mean something. Getting
// it wrong is invisible — a floor set low turns ordinary turns into "matches" and the block fills
// with noise that looks like a working feature.
const SIM_FLOOR = 0.42;
const SIM_CEIL = 0.60;

const vectorCache = new Map();
let probeState = { at: 0, port: 0, ok: false, detail: '' };

function digest(text) {
    return crypto.createHash('sha1').update(String(text)).digest('hex');
}

function localPort() {
    const raw = Number(process.env[LOCAL_PORT_ENV]);
    return Number.isFinite(raw) && raw > 0 ? raw : LOCAL_PORT;
}

/** Cosine of two unit vectors is a dot product; still guarded, because a provider may not normalise. */
function cosine(a, b) {
    if (!a || !b || a.length !== b.length || !a.length) return 0;
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (let i = 0; i < a.length; i += 1) {
        dot += a[i] * b[i];
        na += a[i] * a[i];
        nb += b[i] * b[i];
    }
    if (na <= 0 || nb <= 0) return 0;
    return dot / Math.sqrt(na * nb);
}

/** The measured band mapped to 0..1, so callers can compare semantic to a fixed threshold. */
function normalize(sim) {
    if (typeof sim !== 'number' || !isFinite(sim)) return 0;
    const value = (sim - SIM_FLOOR) / (SIM_CEIL - SIM_FLOOR);
    return Math.max(0, Math.min(1, value));
}

/**
 * Which source made these vectors.
 *
 * Part of the cache key, not decoration: the bundled model answers 512 numbers and a service
 * answers whatever it answers. Switching source mid-chat with a key of text alone would keep
 * serving the other source's vectors, every comparison would fail the length check, and recall
 * would go quiet until the app restarted — the hardest kind of bug to see, because nothing errors.
 */
function sourceTag(coreRoot) {
    const config = provider(coreRoot);
    if (config) return 'service:' + config.endpoint + '|' + config.model;
    return 'local:' + localPort();
}

function cacheKey(tag, text) {
    return (tag || '') + '|' + digest(text);
}

function remember(text, vector, tag) {
    if (!vector) return;
    const key = cacheKey(tag, text);
    if (vectorCache.has(key)) vectorCache.delete(key);
    vectorCache.set(key, vector);
    while (vectorCache.size > CACHE_LIMIT) {
        const oldest = vectorCache.keys().next().value;
        if (oldest === undefined) break;
        vectorCache.delete(oldest);
    }
    // Keep unnormalised providers comparable with the local one.
    let norm = 0;
    for (let i = 0; i < vector.length; i += 1) norm += vector[i] * vector[i];
    if (norm > 0 && Math.abs(norm - 1) > 0.01) {
        const scale = Math.sqrt(norm);
        for (let i = 0; i < vector.length; i += 1) vector[i] /= scale;
    }
}

function cached(text, tag) {
    return vectorCache.get(cacheKey(tag, text)) || null;
}

/** Concatenated mean of the sentence vectors: a turn is several sentences, a vector is one. */
function meanVector(vectors) {
    const present = vectors.filter(function (row) { return row && row.length; });
    if (!present.length) return null;
    const out = new Float64Array(present[0].length);
    for (const row of present) {
        if (row.length !== out.length) continue;
        for (let i = 0; i < out.length; i += 1) out[i] += row[i];
    }
    let norm = 0;
    for (let i = 0; i < out.length; i += 1) norm += out[i] * out[i];
    norm = Math.sqrt(norm);
    if (norm <= 0) return null;
    return Float32Array.from(out, function (value) { return value / norm; });
}

function parseVector(csv) {
    if (typeof csv !== 'string' || !csv) return null;
    const parts = csv.split(',');
    const out = new Float32Array(parts.length);
    for (let i = 0; i < parts.length; i += 1) {
        const value = Number(parts[i]);
        if (!isFinite(value)) return null;
        out[i] = value;
    }
    return out;
}

/** A single request/response over loopback. Kept hand-rolled: the engine ships no HTTP client. */
function localRequest(method, path, body, timeoutMs) {
    return new Promise(function (resolve, reject) {
        const payload = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
        const headers = {};
        if (payload) {
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = payload.length;
        }
        let settled = false;
        let guard = null;
        // A socket timeout only fires while the connection is idle: a server that accepts the
        // request and then stops writing leaves this promise pending with nothing to time it out.
        // In a request path that costs one late reply; in a background warm it means the job never
        // finishes and never reports, which is what a stalled caller looks like from outside.
        const settle = function (finish, value) {
            if (settled) return;
            settled = true;
            if (guard) clearTimeout(guard);
            finish(value);
        };
        const request = http.request({
            host: LOCAL_HOST,
            port: localPort(),
            path: path,
            method: method,
            headers: headers,
            timeout: timeoutMs,
        }, function (response) {
            const chunks = [];
            let size = 0;
            response.on('data', function (chunk) {
                size += chunk.length;
                if (size > MAX_RESPONSE_BYTES) {
                    request.destroy(new Error('response too large'));
                    return;
                }
                chunks.push(chunk);
            });
            response.on('end', function () {
                settle(resolve, { status: response.statusCode || 0, text: Buffer.concat(chunks).toString('utf8') });
            });
        });
        guard = setTimeout(function () {
            request.destroy(new Error('timeout'));
            settle(reject, new Error('timeout'));
        }, Math.max(timeoutMs, 250));
        request.on('timeout', function () { request.destroy(new Error('timeout')); });
        request.on('error', function (error) { settle(reject, error); });
        if (payload) request.write(payload);
        request.end();
    });
}

/** Whether the bundled model is answering right now. Cached: a probe per generation is waste. */
async function probeLocal(force) {
    const now = Date.now();
    const port = localPort();
    const ttl = probeState.ok ? PROBE_TTL_MS : PROBE_FAIL_TTL_MS;
    if (!force && probeState.at && probeState.port === port && now - probeState.at < ttl) return probeState;
    try {
        const response = await localRequest('GET', '/health', null, PROBE_TIMEOUT_MS);
        const parsed = JSON.parse(response.text);
        probeState = {
            at: Date.now(),
            port: port,
            ok: Boolean(parsed && parsed.ok),
            detail: parsed && parsed.status ? String(parsed.status) : '',
        };
    } catch (error) {
        probeState = {
            at: Date.now(),
            port: port,
            ok: false,
            detail: error && error.message ? error.message : 'unreachable',
        };
    }
    return probeState;
}

/**
 * The configured service, when the reader filled one in. Null means "use the local model".
 *
 * Read from the options file first so switching between the bundled model and a service takes
 * effect on the next generation instead of on the next app start; the environment is the fallback
 * for a core started without the wrapper.
 */
function provider(coreRoot) {
    const options = coreOpts.read(coreRoot);
    const fromFile = options && typeof options.chatMemoryEmbeddingEndpoint === 'string'
        ? options.chatMemoryEmbeddingEndpoint
        : '';
    const env = process.env;
    const rawEndpoint = fromFile || env.STCTRL_MEMORY_EMBEDDING_ENDPOINT || '';
    const model = String(
        (options && typeof options.chatMemoryEmbeddingModel === 'string'
            ? options.chatMemoryEmbeddingModel
            : '') || env.STCTRL_MEMORY_EMBEDDING_MODEL || '',
    ).trim();
    const apiKey = String(
        (options && typeof options.chatMemoryEmbeddingKey === 'string'
            ? options.chatMemoryEmbeddingKey
            : '') || env.STCTRL_MEMORY_EMBEDDING_API_KEY || '',
    ).trim();
    if (!rawEndpoint || !model) return null;
    // The environment gate only applies when the file says nothing: a reader who typed an address
    // in the console meant it, whatever the process was started with.
    if (!fromFile && env.STCTRL_MEMORY_EMBEDDING_ENABLED !== '1') return null;
    const endpoint = tavernEndpoint.normalizeEndpoint(rawEndpoint);
    if (!endpoint) return null;
    return { endpoint: endpoint, model: model, apiKey: apiKey };
}

/** One OpenAI-compatible /embeddings call. */
function providerEmbed(config, texts, timeoutMs) {
    return new Promise(function (resolve, reject) {
        let url;
        try {
            url = new URL(config.endpoint.replace(/\/+$/, '') + '/embeddings');
        } catch (error) {
            reject(error);
            return;
        }
        const transport = url.protocol === 'https:' ? https : http;
        const payload = Buffer.from(JSON.stringify({ model: config.model, input: texts }), 'utf8');
        const headers = {
            'Content-Type': 'application/json',
            'Content-Length': payload.length,
        };
        if (config.apiKey) headers.Authorization = 'Bearer ' + config.apiKey;
        let settled = false;
        let guard = null;
        // Timed the same way as the local request, for the same reason: a socket timeout only fires
        // while the connection is idle, so a service that accepts the request and then stops
        // writing leaves this promise pending forever. In the request path that is one late reply;
        // in a background pass it is a job that never reports and a page stuck saying "building".
        const settle = function (finish, value) {
            if (settled) return;
            settled = true;
            if (guard) clearTimeout(guard);
            finish(value);
        };
        const request = transport.request(url, { method: 'POST', headers: headers, timeout: timeoutMs },
            function (response) {
                const chunks = [];
                let size = 0;
                response.on('data', function (chunk) {
                    size += chunk.length;
                    if (size > MAX_RESPONSE_BYTES) {
                        request.destroy(new Error('response too large'));
                        return;
                    }
                    chunks.push(chunk);
                });
                response.on('end', function () {
                    settle(resolve, { status: response.statusCode || 0, text: Buffer.concat(chunks).toString('utf8') });
                });
            });
        guard = setTimeout(function () {
            request.destroy(new Error('timeout'));
            settle(reject, new Error('timeout'));
        }, Math.max(timeoutMs, 250));
        request.on('timeout', function () { request.destroy(new Error('timeout')); });
        request.on('error', function (error) { settle(reject, error); });
        request.write(payload);
        request.end();
    });
}

/**
 * Vectors for these sentences, by text. Missing entries mean "not available", never "zero".
 *
 * Cache first, so a repeated turn costs nothing; then whichever source is configured. The
 * deadline is enforced by racing the transport, not by checking a clock between chunks: a hung
 * socket is the case that matters and a clock check cannot interrupt one.
 */
async function embedMany(texts, options) {
    const settings = options || {};
    const tag = sourceTag(settings.coreRoot);
    const wanted = [];
    const seen = new Set();
    for (const text of texts || []) {
        const value = String(text || '').trim().slice(0, 400);
        if (!value) continue;
        const key = cacheKey(tag, value);
        if (seen.has(key) || vectorCache.has(key)) continue;
        seen.add(key);
        wanted.push(value);
    }
    if (!wanted.length) return;
    const deadline = typeof settings.deadlineMs === 'number' ? settings.deadlineMs : DEFAULT_DEADLINE_MS;
    const config = provider(settings.coreRoot);
    const sender = config
        ? function (batch, timeoutMs) { return providerEmbed(config, batch, timeoutMs); }
        : async function (batch, timeoutMs) {
            const state = await probeLocal();
            if (!state.ok) throw new Error('local model ' + (state.detail || 'unavailable'));
            return localRequest('POST', '/embed', { texts: batch }, timeoutMs);
        };
    const started = Date.now();
    // Chunks rather than one call: the first chunk is what the ranking needs most (candidates
    // arrive in rank order), and a slow tail must not cost the head its answer.
    const CHUNK = config ? REMOTE_CHUNK : LOCAL_CHUNK;
    // A chunk that fails is skipped, not fatal: one batch of eight sentences that times out used
    // to end the whole attempt, so those eight blocked every sentence behind them — a chat would
    // stop at 92% and the next press of the button would stop at the same place. Three failures
    // in a row is the model being gone, which no amount of skipping fixes.
    let failures = 0;
    for (let start = 0; start < wanted.length; start += CHUNK) {
        const left = deadline - (Date.now() - started);
        if (left <= 0) break;
        const batch = wanted.slice(start, start + CHUNK);
        let response;
        try {
            response = await sender(batch, left);
        } catch (error) {
            failures += 1;
            if (failures >= 3) break;
            continue;
        }
        if (!response || response.status < 200 || response.status >= 300) {
            failures += 1;
            if (failures >= 3) break;
            continue;
        }
        failures = 0;
        let parsed = null;
        try {
            parsed = JSON.parse(response.text);
        } catch (error) {
            break;
        }
        if (!parsed) break;
        if (Array.isArray(parsed.vectors)) {
            parsed.vectors.forEach(function (row, index) {
                if (index < batch.length) remember(batch[index], parseVector(row), tag);
            });
        } else if (Array.isArray(parsed.data)) {
            // OpenAI returns rows out of order with an index each; trusting the array order
            // silently pairs a sentence with the wrong vector.
            const rows = parsed.data.slice().sort(function (a, b) {
                return (a && a.index ? a.index : 0) - (b && b.index ? b.index : 0);
            });
            rows.forEach(function (row, index) {
                const vector = row && Array.isArray(row.embedding) ? Float32Array.from(row.embedding) : null;
                if (index < batch.length) remember(batch[index], vector, tag);
            });
        } else {
            break;
        }
        // Handing the core back between batches. Only a background pass asks for this: it runs for
        // minutes, and holding the CPU solid for all of it is what a reader feels as the phone
        // getting hot. The request path passes nothing and keeps going without a pause.
        const pause = Number(settings.yieldMs);
        if (pause > 0) await new Promise(function (resolve) { setTimeout(resolve, pause); });
    }
}

/**
 * How many turns one generation may spend a vector on.
 *
 * The pool is the lexical ranking's head, and a paraphrase often ranks low in it — measured, the
 * correct turn for "what did I bring her for breakfast" was around 30th by words alone. Fourteen
 * was too few to contain it. The cost is bounded by the cache instead of the count: turn text is
 * stable, so after the first few questions in a chat only the question itself still needs a pass.
 */
const POOL_LIMIT = 48;

/**
 * Cosine per candidate text, or null when nothing could be embedded.
 *
 * Answers with an array aligned to `texts`, using NaN-like zero for the ones without a vector;
 * the caller decides what zero means, because in the lexical ranking a missing vector and an
 * unrelated turn are treated the same way.
 */
async function similarities(query, texts, options) {
    const question = String(query || '').trim().slice(0, 400);
    if (!question) return null;
    const list = (texts || []).map(function (text) { return String(text || ''); });
    if (!list.length) return null;
    await embedMany([question].concat(list), options);
    const tag = sourceTag(options && options.coreRoot);
    const queryVector = cached(question, tag);
    if (!queryVector) return null;
    const out = new Array(list.length);
    let found = 0;
    for (let i = 0; i < list.length; i += 1) {
        const vector = cached(list[i], tag);
        if (!vector) {
            out[i] = 0;
            continue;
        }
        found += 1;
        out[i] = cosine(queryVector, vector);
    }
    return found ? out : null;
}

/**
 * How many of these texts already have a vector.
 *
 * A caller that fills the cache in the background has no query and no similarity to read, so this
 * is the only progress signal it has: embedMany returns nothing and stops when its deadline runs
 * out, which is indistinguishable from "finished" without a count.
 */
function cachedCount(texts, options) {
    const tag = sourceTag(options && options.coreRoot);
    let found = 0;
    for (const text of texts || []) {
        const value = String(text || '').trim().slice(0, 400);
        if (value && cached(value, tag)) found += 1;
    }
    return found;
}

/**
 * Whether vectors are part of recall at all.
 *
 * The switch is read from the options file on every call: it is flipped in the console while the
 * core keeps running, and a start-up environment variable would make the flip do nothing until
 * the app restarted. With the switch on and nothing configured, the bundled model is the source.
 */
function enabled(coreRoot, env) {
    const setting = coreOpts.flag(coreRoot, 'chatMemoryEmbedding');
    if (setting !== undefined) return setting;
    // Off unless the file says otherwise. The switch is the reader's, and the cost behind it is a
    // first pass over every sentence of a chat — minutes to tens of minutes on a long role-play.
    // A default of on would spend that on every install before anyone asked for it.
    const source = env || process.env;
    return source.STCTRL_CHAT_MEMORY_EMBEDDING === '1';
}

/** Diagnostics for the console: which source would answer, and whether it is answering now. */
async function describe(coreRoot) {
    const config = provider(coreRoot);
    if (config) return { source: 'service', endpoint: config.endpoint, model: config.model };
    const state = await probeLocal(true);
    return { source: 'local', ok: state.ok, status: state.detail };
}

/**
 * The cache key a text would have, without embedding it.
 *
 * The on-disk store keeps vectors against this digest, so a later run can tell "already computed"
 * from "never computed" without holding the text or paying for it again.
 */
function digestOf(text) {
    return digest(String(text || '').trim().slice(0, 400));
}

/** Which source a store belongs to. Part of the file name, so a model change starts a new file. */
function sourceOf(coreRoot) {
    return sourceTag(coreRoot);
}

/** One vector by digest, for writing it out. */
function vectorFor(digestHex, tag) {
    return vectorCache.get((tag || '') + '|' + digestHex) || null;
}

/**
 * Puts a vector back that came from disk.
 *
 * Trusted as already-normalised: the file was written by this module, which normalises on the way
 * in. Returns whether it was new, so a loader can report how much it recovered.
 */
function restore(digestHex, vector, tag) {
    if (!digestHex || !vector || !vector.length) return false;
    const key = (tag || '') + '|' + digestHex;
    if (vectorCache.has(key)) return false;
    vectorCache.set(key, vector);
    while (vectorCache.size > CACHE_LIMIT) {
        const oldest = vectorCache.keys().next().value;
        if (oldest === undefined) break;
        vectorCache.delete(oldest);
    }
    return true;
}

function resetCache() {
    vectorCache.clear();
    probeState = { at: 0, port: 0, ok: false, detail: '' };
}

module.exports = {
    LOCAL_PORT: LOCAL_PORT,
    POOL_LIMIT: POOL_LIMIT,
    SIM_FLOOR: SIM_FLOOR,
    SIM_CEIL: SIM_CEIL,
    cachedCount: cachedCount,
    enabled: enabled,
    embedMany: embedMany,
    similarities: similarities,
    cosine: cosine,
    normalize: normalize,
    meanVector: meanVector,
    digestOf: digestOf,
    sourceOf: sourceOf,
    vectorFor: vectorFor,
    restore: restore,
    provider: provider,
    probeLocal: probeLocal,
    describe: describe,
    resetCache: resetCache,
};
