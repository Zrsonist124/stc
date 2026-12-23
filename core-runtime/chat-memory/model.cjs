'use strict';
// Talks to the model the user already configured in the tavern. The connection is read
// through tavern-endpoint.cjs, which the agent runtime shares, so a repaired address works
// for both instead of only where it was fixed.

const fs = require('node:fs');
const path = require('node:path');

// The endpoint rules live in one place: the agent runtime needs the same repair for
// addresses the user pasted without a scheme, and two copies drifted before.
const endpoint = require('./tavern-endpoint.cjs');
const coreOpts = require('./core-opts.cjs');

const ENDPOINTS = endpoint.ENDPOINTS;
const resolveTavernModel = endpoint.resolveTavernModel;

// A reasoning model can think for minutes on a dense prompt; two minutes cut real
// answers off and the pass recorded that as a hard failure.
// Long enough for a reasoning model to think through a batch, short enough that a stuck call
// does not hold the chat's lease for the whole afternoon: three attempts at five minutes each
// kept every other dispatch at busy and looked exactly like consolidation refusing to start.
// One answer from the archiving model. A batch of twelve thousand characters comes back in
// ten to thirty seconds on a healthy endpoint; past forty-five the call is the problem, not the
// answer, and waiting out the platform's own limit only makes the page look frozen.
const DEFAULT_TIMEOUT_MS = 45000;
// Transient provider answers: busy, rate-limited, gateway hiccup. They cost nothing to
// retry because no completion was produced.
const RETRY_STATUSES = [408, 425, 429, 500, 502, 503, 504];
const RETRY_DELAYS_MS = [2000, 6000];

function extractText(payload) {
    const choice = payload && Array.isArray(payload.choices) ? payload.choices[0] : null;
    const message = choice && choice.message ? choice.message : null;
    if (!message) return '';
    if (typeof message.content === 'string') return message.content;
    if (Array.isArray(message.content)) {
        return message.content
            .map(function (part) { return part && typeof part.text === 'string' ? part.text : ''; })
            .join('');
    }
    return '';
}

/** The system prompt and the turns, split the way non-OpenAI APIs want them. */
function splitMessages(messages) {
    const system = messages
        .filter(function (m) { return m && m.role === 'system'; })
        .map(function (m) { return String(m.content || ''); })
        .join('\n\n')
        .trim();
    const turns = messages
        .filter(function (m) { return m && m.role !== 'system'; })
        .map(function (m) {
            return {
                role: m.role === 'assistant' ? 'assistant' : 'user',
                content: String(m.content || ''),
            };
        });
    return { system: system, turns: turns };
}

function anthropicBody(resolved, messages, maxTokens) {
    const parts = splitMessages(messages);
    const body = {
        model: resolved.model,
        max_tokens: maxTokens,
        temperature: 0,
        messages: parts.turns,
    };
    // The Messages API takes the system prompt as its own field; as a turn it is rejected.
    if (parts.system) body.system = parts.system;
    return body;
}

function geminiBody(resolved, messages, maxTokens) {
    const parts = splitMessages(messages);
    const body = {
        contents: parts.turns.map(function (turn) {
            return {
                // Google names the assistant side "model", not "assistant".
                role: turn.role === 'assistant' ? 'model' : 'user',
                parts: [{ text: turn.content }],
            };
        }),
        generationConfig: { temperature: 0, maxOutputTokens: maxTokens },
    };
    if (parts.system) body.systemInstruction = { parts: [{ text: parts.system }] };
    return body;
}

function gatewayFor(resolved) {
    if (resolved.protocol === 'anthropic') {
        return {
            url: resolved.baseUrl + '/messages',
            headers: { 'x-api-key': resolved.apiKey, 'anthropic-version': '2023-06-01' },
            body: anthropicBody,
            text: function (payload) {
                const blocks = payload && Array.isArray(payload.content) ? payload.content : [];
                return blocks
                    .map(function (block) { return block && typeof block.text === 'string' ? block.text : ''; })
                    .join('');
            },
        };
    }
    if (resolved.protocol === 'gemini') {
        return {
            url: resolved.baseUrl + '/models/' + encodeURIComponent(resolved.model)
                + ':generateContent?key=' + encodeURIComponent(resolved.apiKey || ''),
            headers: {},
            body: geminiBody,
            text: function (payload) {
                const candidate = payload && Array.isArray(payload.candidates) ? payload.candidates[0] : null;
                const parts = candidate && candidate.content && Array.isArray(candidate.content.parts)
                    ? candidate.content.parts : [];
                return parts
                    .map(function (part) { return part && typeof part.text === 'string' ? part.text : ''; })
                    .join('');
            },
        };
    }
    return {
        url: resolved.baseUrl + '/chat/completions',
        headers: resolved.apiKey ? { Authorization: 'Bearer ' + resolved.apiKey } : {},
        body: function (r, messages, maxTokens) {
            return {
                model: r.model,
                messages: messages,
                temperature: 0,
                stream: false,
                // Reasoning models spend this budget on hidden thinking before the answer
                // starts; the richer the prompt (state schema, roster, entries), the longer the
                // thinking. Caps of 3200 and later 8000 both ended with an empty content field
                // and finish_reason=length on the same chats.
                max_tokens: maxTokens,
            };
        },
        text: extractText,
    };
}

// Providers name the same condition differently: OpenAI and most compatible endpoints say
// "length", the Messages API says "max_tokens", Gemini says "MAX_TOKENS".
const TRUNCATED_REASONS = ['length', 'max_tokens', 'MAX_TOKENS'];

/** The address a request was aimed at, without credentials, query or path. */
function addressOf(url) {
    try {
        const parsed = new URL(url);
        return { label: parsed.host || url, hostname: parsed.hostname || '' };
    } catch (e) {
        return { label: String(url || ''), hostname: '' };
    }
}

// Undici throws one TypeError whose message is the four words "fetch failed"; everything that
// says why sits on `cause`. On its own it tells the reader nothing, so it is never shown as is.
// print exactly that.
const NETWORK_REASONS = {
    ENOTFOUND: '域名解析失败，找不到这个地址',
    EAI_AGAIN: '域名暂时解析不出来',
    ECONNREFUSED: '对方拒绝连接',
    ECONNRESET: '连接被中断',
    EPIPE: '连接被中断',
    ETIMEDOUT: '连接超时',
    UND_ERR_CONNECT_TIMEOUT: '连接超时',
    UND_ERR_SOCKET: '连接被中断',
    EHOSTUNREACH: '这个地址在当前网络下无法到达',
    ENETUNREACH: '当前网络不可用',
    CERT_HAS_EXPIRED: '服务器证书已过期',
    DEPTH_ZERO_SELF_SIGNED_CERT: '服务器证书不受信任',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: '服务器证书不受信任',
    ERR_TLS_CERT_ALTNAME_INVALID: '服务器证书与地址不匹配',
};

/** True for an address only this device or its own network can answer. */
function isPrivateHost(hostname) {
    if (!hostname) return false;
    const name = hostname.toLowerCase();
    if (name === 'localhost' || name === '::1' || name === '[::1]') return true;
    if (/^127\./.test(name)) return true;
    if (/^10\./.test(name)) return true;
    if (/^192\.168\./.test(name)) return true;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(name)) return true;
    return false;
}

/**
 * Replaces a transport failure with a sentence that names the host and the reason.
 *
 * The page shows this text, so it has to answer "which address, and why" — a reader who cannot
 * tell whether the model server is down, the network is off, or the URL is wrong has no next
 * step. Anything that is not a transport failure is returned untouched.
 */
function readableNetworkError(error, url) {
    if (!error || error.name !== 'TypeError') return error;
    const cause = error.cause || null;
    const code = String((cause && (cause.code || cause.errno)) || '').trim();
    const address = addressOf(url);
    const reason = NETWORK_REASONS[code] || '';
    let text = '连不上 ' + address.label + (reason ? '：' + reason : '') + '。';
    if (isPrivateHost(address.hostname)) {
        text += '这是一个本机或局域网地址，需要提供该地址的程序正在运行，手机也要处在同一个网络里。';
    } else {
        text += '请检查网络，或到「用模型整理」里确认地址。';
    }
    const readable = new Error(text);
    readable.network = true;
    readable.cause = error.cause;
    return readable;
}

function finishReasonOf(payload) {
    const choice = payload && Array.isArray(payload.choices) ? payload.choices[0] : null;
    return (choice && choice.finish_reason)
        || (payload && Array.isArray(payload.candidates) && payload.candidates[0]
            && payload.candidates[0].finishReason)
        || (payload && payload.stop_reason)
        || 'unknown';
}

/**
 * One non-streaming completion, in whatever shape the configured source speaks.
 *
 * Streaming buys nothing here: the answer is a small JSON object and a half-parsed
 * summary is worse than a slow one.
 */
async function completeWith(resolved, messages, options) {
    const settings = options || {};
    if (!resolved || resolved.problem) {
        // The message is shown as-is on the memory page, so it names the fix rather
        // than the field that happened to be empty.
        throw new Error(endpoint.describeProblem(resolved));
    }
    const gateway = gatewayFor(resolved);
    const maxTokens = settings.maxTokens || 16000;
    const timeoutMs = settings.timeoutMs || DEFAULT_TIMEOUT_MS;
    const body = JSON.stringify(gateway.body(resolved, messages, maxTokens));

    const attempt = async function () {
        const controller = new AbortController();
        let timedOut = false;
        let stopped = false;
        const timeout = setTimeout(function () { timedOut = true; controller.abort(); }, timeoutMs);
        // A stop has to reach the call that is running, not only the next one: a slow model holds
        // the lease for the whole timeout, and the reader's press looked like nothing happened.
        const stopAsked = typeof settings.stopAsked === 'function' ? settings.stopAsked : null;
        const watch = stopAsked ? setInterval(function () {
            try {
                if (stopAsked()) { stopped = true; controller.abort(); }
            } catch (error) { /* a read failure is not a stop */ }
        }, 250) : null;
        try {
            const response = await fetch(gateway.url, {
                method: 'POST',
                headers: Object.assign({
                    'Content-Type': 'application/json',
                    'Accept': 'application/json',
                }, gateway.headers || {}),
                body: body,
                signal: controller.signal,
            });
            if (!response.ok) {
                const text = await response.text().catch(function () { return ''; });
                const error = new Error('HTTP ' + response.status + ' ' + String(text).slice(0, 200));
                error.status = response.status;
                throw error;
            }
            return await response.json();
        } catch (error) {
            if (stopped) {
                const readable = new Error('已停止这次整理。');
                readable.cancelled = true;
                throw readable;
            }
            if (timedOut) {
                // The reader sees this line on the memory page; naming the wait and the
                // way out is more useful than the platform's "operation was aborted".
                const readable = new Error(
                    '等了 ' + Math.round(timeoutMs / 1000) + ' 秒模型没有回应，已取消这次整理。'
                    + '可以调小一次整理的量、换个更快的模型，或稍后再试。',
                );
                readable.timeout = true;
                throw readable;
            }
            throw error;
        } finally {
            clearTimeout(timeout);
            if (watch) clearInterval(watch);
        }
    };

    let payload = null;
    for (let index = 0; ; index++) {
        try {
            payload = await attempt();
            break;
        } catch (error) {
            // A timeout is not retried: the engine already answers it by halving the slice, and
            // repeating the same oversized request only adds another full wait.
            const timedOut = error && error.timeout === true;
            const retryable = !timedOut && settings.retries !== false && error
                && (RETRY_STATUSES.indexOf(error.status) >= 0
                    || error.name === 'TypeError');
            // Translated once the retries are spent: a transient refusal still gets its second
            // and third chance, and only the failure the reader ends up seeing is explained.
            if (!retryable || index >= RETRY_DELAYS_MS.length) {
                throw readableNetworkError(error, gateway.url);
            }
            await new Promise(function (resolve) { setTimeout(resolve, RETRY_DELAYS_MS[index]); });
        }
    }

    {
        const text = gateway.text(payload);
        const reason = finishReasonOf(payload);
        // Nothing at all came back and the reason says the budget ran out: a reasoning model spent
        // every token thinking, or the answer needed more room than it was given. Checked before the
        // empty case so the pass can ask for a smaller batch — recording that as "the model returned
        // nothing" turned a size problem into a failure the reader could only answer by retrying the
        // same batch and getting the same nothing.
        if (!text && TRUNCATED_REASONS.indexOf(reason) >= 0) {
            const error = new Error('reply truncated (finish_reason=' + reason + ')');
            error.truncated = true;
            throw error;
        }
        if (!text) {
            // A provider that answers 200 with an empty body is a different thing: there is nothing
            // to shrink, so this stays a plain failure.
            throw new Error('empty completion (finish_reason=' + reason + ')');
        }
        // Text that stopped because the budget ran out is a half-written object. Parsing what
        // made it through would file half a slice and then advance the watermark past the rest,
        // which is the silent-loss case this pass exists to avoid.
        //
        // The flag is what lets the caller tell this apart from a provider failure: a truncated
        // reply is not a broken connection, it is a batch that was too big for the answer it
        // earned, and the pass answers that by asking for less rather than by giving up.
        if (TRUNCATED_REASONS.indexOf(reason) >= 0) {
            const error = new Error('reply truncated (finish_reason=' + reason + ')');
            error.truncated = true;
            throw error;
        }
        return text;
    }
}

// How much context a model family takes, conservatively. A budget sized to the family means a
// consolidation batch fits the window the model actually has: a 64k model can take a slice three
// times the size of the one a small local model can, and one fixed number was wrong for both.
const CONTEXT_WINDOWS = [
    [/deepseek/i, 65536],
    [/gpt-4o|gpt-4\.1|gpt-5|o1|o3|o4/i, 131072],
    [/gpt-4-turbo/i, 131072],
    [/gpt-3\.5|^gpt-4$/i, 8192],
    [/claude/i, 200000],
    [/gemini/i, 1000000],
    [/glm/i, 131072],
    [/kimi|moonshot/i, 131072],
    [/qwen/i, 32768],
    [/grok/i, 131072],
    [/mixtral|mistral/i, 32768],
    [/llama/i, 16384],
];
const UNKNOWN_WINDOW_TOKENS = 16384;

/**
 * The context window a model answers within, as a conservative guess from its name.
 *
 * The tavern's own max_context setting is deliberately not used: it prices the chat history the
 * tavern sends, readers leave it at unrelated defaults, and its "unlocked" placeholder (two
 * million tokens) makes it useless as a ceiling. The model's family says what the pass can
 * actually carry.
 */
function contextWindowOf(model) {
    const name = String(model || '');
    for (const row of CONTEXT_WINDOWS) {
        if (row[0].test(name)) return row[1];
    }
    return UNKNOWN_WINDOW_TOKENS;
}

// Tokens the pass needs besides the slice: the digest of everything before it, the state slots,
// the protocol, and the answer it is about to write.
const RESERVE_TOKENS = 2500;
// Chinese text runs about 1.4 characters per token on current tokenisers; assuming fewer
// characters per token would oversize the slice and risk a window overflow.
const CHARS_PER_TOKEN = 1.4;
const MIN_SLICE_CHARS = 4000;
const MAX_SLICE_CHARS = 30000;

/**
 * The zone of the window where attention is actually good, in tokens.
 *
 * A window is not a quality spec: long-context models recall the beginning and the end well and
 * lose the middle, and recall degrades with total length even inside the window. Sizing a batch
 * to the full window would put most of the slice in the part of the context the model reads
 * worst — exactly the rows a summary is most likely to drop. So the slice targets a quarter of
 * the window, never below a floor where the pass is still worth a call and never above a cap
 * where long models stop gaining, and always inside the window itself.
 */
function attentionZone(windowTokens) {
    const quarter = Math.min(windowTokens * 0.25, 24576);
    return Math.min(windowTokens, Math.max(quarter, 8192));
}

/** How many characters of conversation one consolidation batch may carry. */
function sliceBudgetFor(windowTokens) {
    const usable = Math.max(attentionZone(windowTokens) - RESERVE_TOKENS, 1000);
    return Math.min(
        Math.max(Math.floor(usable * CHARS_PER_TOKEN), MIN_SLICE_CHARS),
        MAX_SLICE_CHARS,
    );
}

/**
 * The batch size for the model the tavern is configured with, or the old fixed default when no
 * model can be resolved (the pass cannot run then either, so the value only has to be sane).
 */
function resolveSliceBudget(coreDir) {
    // Sized for the model that will read the batch, not for whichever one the tavern happens to
    // have selected: a smaller model chosen for this job has to be fed smaller slices.
    const resolved = resolveMemoryModel(coreDir);
    if (!resolved) return 12000;
    return sliceBudgetFor(contextWindowOf(resolved.model));
}

/**
 * The connection the memory pass uses.
 *
 * The tavern's own model is the default: a reader who has configured one connection expects the
 * console to use it, and a second copy of those settings would drift from it. A separate
 * connection exists for the case that model is too expensive or too slow for this one job —
 * consolidation reads whole chats, and a small model does it for a fraction of the bill.
 *
 * A chosen connection that is incomplete is reported as incomplete rather than quietly replaced
 * by the tavern's. Falling back would bill the reader for the model they were trying to avoid,
 * and nothing on screen would say so.
 */
/**
 * One tiny completion, to find out whether the configured model answers at all.
 *
 * A rebuild empties the archive before it reads anything back, so a model that cannot be reached
 * leaves the reader with an empty archive where their memory had been. This runs first: one
 * short call is cheap next to a rewind that cannot be undone.
 */
async function probeModel(resolved) {
    try {
        await completeWith(resolved, [{ role: 'user', content: 'ok' }], {
            maxTokens: 16,
            timeoutMs: 8000,
            retries: false,
        });
        return { ok: true, detail: '' };
    } catch (error) {
        // Answering with nothing is still answering: the address, the key and the route all work,
        // which is the only thing this probe is asking about. A reply cut at the token budget says
        // the same — sixteen tokens is short enough that a reasoning model spends them before it
        // writes a word, and reading that as "unreachable" refused every rebuild the reader asked
        // for while the model was perfectly healthy.
        const message = String((error && error.message) || '');
        if (/^empty completion/.test(message) || /^reply truncated/.test(message)) {
            return { ok: true, detail: '' };
        }
        return { ok: false, detail: String(message || '模型没有回应') };
    }
}

function resolveMemoryModel(coreDir) {
    const options = coreOpts.read(coreDir);
    const chosen = options && options.chatMemoryModel && typeof options.chatMemoryModel === 'object'
        ? options.chatMemoryModel
        : null;
    if (!chosen || chosen.mode !== 'custom') return resolveTavernModel(coreDir);
    const name = typeof chosen.model === 'string' ? chosen.model.trim() : '';
    const baseUrl = endpoint.normalizeEndpoint(chosen.endpoint);
    // No key requirement here: a hand-entered endpoint may be a local runtime or a keyless
    // proxy, and a cloud one without a key fails with a 401 that names the problem anyway.
    const apiKey = typeof chosen.apiKey === 'string' && chosen.apiKey.trim()
        ? chosen.apiKey.trim()
        : null;
    let problem = null;
    let detail = '';
    if (!baseUrl) {
        problem = 'url';
        detail = '记忆整理用的地址不完整：到记忆中心的「用模型整理」里填完整网址，例如 https://api.siliconflow.cn/v1';
    } else if (!name) {
        problem = 'model';
        detail = '记忆整理没有指定模型：到记忆中心的「用模型整理」里填一个模型名';
    }
    return {
        source: 'memory',
        model: name,
        baseUrl: baseUrl,
        apiKey: apiKey,
        protocol: 'openai',
        problem: problem,
        detail: detail,
        ok: !problem,
    };
}

module.exports = {
    ENDPOINTS: ENDPOINTS,
    resolveTavernModel: resolveTavernModel,
    resolveMemoryModel: resolveMemoryModel,
    probeModel: probeModel,
    readableNetworkError: readableNetworkError,
    extractText: extractText,
    completeWith: completeWith,
    DEFAULT_TIMEOUT_MS: DEFAULT_TIMEOUT_MS,
    CONTEXT_WINDOWS: CONTEXT_WINDOWS,
    UNKNOWN_WINDOW_TOKENS: UNKNOWN_WINDOW_TOKENS,
    contextWindowOf: contextWindowOf,
    attentionZone: attentionZone,
    sliceBudgetFor: sliceBudgetFor,
    resolveSliceBudget: resolveSliceBudget,
};
