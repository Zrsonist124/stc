'use strict';
// The memory service: the HTTP API the console reads chat archives through.
// Two entry modes:
//   - mounted: server-wrapper requires this module and calls startService(), so the service shares
//     the core process and dies with it.
//   - standalone: invoked directly, boots itself and registers process-level guards.

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const RUNTIME_VERSION = '0.3.0';
const DEFAULT_PORT = 8123;
const STANDALONE = require.main === module;

// The embedded node is compiled without ICU. A missing Intl makes pi's date
// and number formatting throw inside model payloads, so install a minimal
// stand-in exactly like the core wrapper does, only when absent.
if (!globalThis.Intl || typeof globalThis.Intl.DateTimeFormat !== 'function') {
    globalThis.Intl = {
        DateTimeFormat: function () {
            return {
                format: function (date) { return String(date); },
                formatRange: function (a, b) { return String(a) + ' - ' + String(b); },
                resolvedOptions: function () { return { locale: 'en', timeZone: 'UTC' }; },
            };
        },
        NumberFormat: function () {
            return { format: function (n) { return String(n); } };
        },
        Collator: function () {
            return { compare: function (a, b) { return String(a).localeCompare(String(b)); } };
        },
        PluralRules: function () {
            return { select: function () { return 'other'; } };
        },
        RelativeTimeFormat: function () {
            return { format: function (n, unit) { return String(n) + ' ' + unit; } };
        },
        ListFormat: function () {
            return { format: function (list) { return list.join(', '); } };
        },
        DisplayNames: function () {
            return { of: function (code) { return code; } };
        },
        getCanonicalLocales: function (locales) { return Array.isArray(locales) ? locales : [locales]; },
        supportedValuesOf: function () { return []; },
    };
}

let started = false;
// The session objects below still describe a chat's working notes; no model connection is built
// from them any more, so this stays null and the session helpers become bookkeeping only.
let agent = null;
let config = {};
let server = null;
let eventLog = [];
// Monotonic id for every recorded event. The log is capped, so an array offset is not a cursor:
// after a shift the same events were served again and the console showed them twice.
let eventSeq = 0;
let authAllow = {};
// Requests must carry this token. The service listens on loopback, which every app on the device
// shares, so the port alone identifies nothing. Written 0600 beside the service state so only this
// app can read it, and refreshed by the client on every call because the core may restart under it.
// A pass that died with the process leaves its progress file behind. Freshness alone cannot
// tell that from a pass that is between batches, so anything stamped before this process started
// cannot be the work of this process.
const BOOT_AT = Date.now();
let memoryToken = '';
const TOKEN_FILE = 'memory-token.txt';
const TOKEN_HEADER = 'x-stctrl-token';
let auditPath = null;
let coreRoot = null;
let dataDirVar = null;
let configPathVar = null;
let sessionsDir = null;
let currentSessionId = null;
const sessions = new Map();
// The prompt is app-wide now, but the reader may still be inside the tavern web view or another
// app when the request lands; a minute was tighter than a human switching context.

// Process-level safety nets belong to the standalone entry only: when mounted,
// server-wrapper already owns these handlers and a second registration would
// replace them.
if (STANDALONE) {
    process.on('uncaughtException', function (err) {
        console.error('[agent] uncaughtException:', err && err.stack ? err.stack : err);
    });
    process.on('unhandledRejection', function (reason) {
        console.error('[agent] unhandledRejection:', reason);
    });
}


function loadConfig(configPath) {
    try {
        const raw = fs.readFileSync(configPath, 'utf8');
        return JSON.parse(raw) || {};
    } catch (e) {
        return {};
    }
}

function loadAuthAllow(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8')) || {};
    } catch (e) {
        return {};
    }
}


/**
 * The token this run accepts, created on first start.
 *
 * A file rather than an argument because the service is mounted by the core and the app is the
 * only caller: the app can read the same file, and another app on the device cannot.
 */
function loadOrCreateToken(file) {
    try {
        const existing = fs.readFileSync(file, 'utf8').trim();
        if (existing.length >= 32) return existing;
    } catch (e) {
        // First run, or a token removed by hand: one is made below.
    }
    const token = crypto.randomBytes(24).toString('hex');
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, token, { mode: 0o600 });
    } catch (error) {
        console.warn('[memory] token file failed:', error.message);
    }
    return token;
}

/** Constant-time compare; a mismatch in length is refused before the compare. */
function authorized(req) {
    const offered = req && req.headers ? req.headers[TOKEN_HEADER] : '';
    if (!memoryToken || typeof offered !== 'string' || !offered) return false;
    if (offered.length !== memoryToken.length) return false;
    try {
        return crypto.timingSafeEqual(Buffer.from(offered), Buffer.from(memoryToken));
    } catch (error) {
        return false;
    }
}



function sessionPath(id) {
    return path.join(sessionsDir, id + '.json');
}

function loadSessions() {
    sessions.clear();
    try {
        fs.mkdirSync(sessionsDir, { recursive: true });
        const files = fs.readdirSync(sessionsDir).filter(function (f) { return f.endsWith('.json'); });
        for (const f of files) {
            try {
                const data = JSON.parse(fs.readFileSync(path.join(sessionsDir, f), 'utf8'));
                if (typeof data.notes !== 'string') data.notes = '';
                // A session written by an older build, or truncated while the app was killed,
                // must not crash the first push into its history.
                if (!Array.isArray(data.messages)) data.messages = [];
                sessions.set(data.id, data);
            } catch (e) { /* skip corrupt session */ }
        }
    } catch (e) { /* no sessions dir yet */ }
    if (!currentSessionId || !sessions.has(currentSessionId)) {
        const ids = Array.from(sessions.keys()).sort(function (a, b) {
            return (sessions.get(b).updatedAt || 0) - (sessions.get(a).updatedAt || 0);
        });
        currentSessionId = ids[0] || null;
    }
}

function saveSession(data) {
    // A turn that finishes after its session was deleted must not resurrect the file: the map
    // is the source of truth, and a save for an unknown id would recreate the deleted chat.
    if (!sessions.has(data.id)) return;
    data.updatedAt = Date.now();
    sessions.set(data.id, data);
    try {
        fs.writeFileSync(sessionPath(data.id), JSON.stringify(data));
    } catch (e) { audit('session_save_failed', { id: data.id, error: e.message }); }
}

function createSession(title) {
    const id = 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const data = {
        id: id,
        title: title || '新会话',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messages: [],
        notes: '',
    };
    // Register before saving: saveSession refuses an id the map does not know, so a late turn
    // cannot resurrect a deleted chat. Saving first would drop every new chat at the very line
    // meant to persist it — the list would stay empty and currentSession() would build a fresh
    // orphan on each request. The order of these two lines is the fix.
    sessions.set(id, data);
    saveSession(data);
    currentSessionId = id;
    return data;
}

function deleteSession(id) {
    const wasCurrent = currentSessionId === id;
    sessions.delete(id);
    try { fs.unlinkSync(sessionPath(id)); } catch (e) {}
    if (wasCurrent) {
        currentSessionId = null;
        // Same stale-context hazard as creating a session: drop the deleted chat's turns from
        // the framework, or the next conversation inherits them sight unseen.
        applySessionToAgent({ messages: [], notes: '' });
    }
}

function currentSession() {
    if (!currentSessionId) return createSession();
    return sessions.get(currentSessionId) || createSession();
}

// pi seeds the run with a system message that carries the whole tool schema. It is rebuilt from
// the system prompt on every boot, so storing it per session duplicated megabytes of JSON and the
// chat page rendered it as a reply. Keep it in memory, never in the session file.
function assistantHasToolCalls(message) {
    if (!message) return false;
    if (Array.isArray(message.toolCalls) && message.toolCalls.length > 0) return true;
    if (Array.isArray(message.content)) {
        return message.content.some(function (part) {
            return part && (part.type === 'toolCall' || part.type === 'tool-call'
                || part.type === 'tool_use');
        });
    }
    return false;
}

/**
 * Drops tool results that no longer answer anything. A turn killed between the call and its
 * result — a crash, a stop, a provider error — left a result with no assistant call in front of
 * it, and the next request was rejected with "messages with role 'tool' must be a response to a
 * preceding message with 'tool_calls'".
 */
function pruneOrphanToolResults(messages) {
    const out = [];
    let allowed = false;
    for (const message of messages) {
        if (!message) continue;
        if (message.role === 'assistant') {
            allowed = assistantHasToolCalls(message);
            out.push(message);
            continue;
        }
        if (message.role === 'toolResult') {
            if (!allowed) continue;
            out.push(message);
            continue;
        }
        allowed = false;
        out.push(message);
    }
    return out;
}

function baselineSystemMessage() {
    if (!agent) return null;
    const first = agent.state.messages[0];
    if (first && first.role === 'system' && !first.compacted) {
        return Object.assign({}, first);
    }
    return null;
}

function applySessionToAgent(session) {
    if (!agent) return;
    const baseline = baselineSystemMessage();
    const stored = session.messages
        .filter(function (m) { return !(m.role === 'system' && !m.compacted); })
        .map(function (m) { return Object.assign({}, m); });
    const sane = pruneOrphanToolResults(stored);
    agent.state.messages = baseline ? [baseline].concat(sane) : sane;
}



// The connection comes from the shared resolver in chat-memory: the memory pass and
// this runtime read the same settings, and a repair applied in one place only is how a
// user ends up with a working chat and a failing memory pass.
const tavernEndpoint = require('./chat-memory/tavern-endpoint.cjs');


// The reader's active SillyTavern preset, folded into every agent turn. The chat side of the
// tavern already speaks through this preset, so the agent answering questions about that same
// story should speak under the same voice and rules; when the reader switches presets, the
// next request picks the new one up. A per-entry length cap drops preset configurator blobs
// (multi-kilobyte editor payloads that describe the preset editor itself, not the story).
var presetCache = { key: '', text: '' };

function recordEvent(type, data) {
    eventSeq += 1;
    eventLog.push({ seq: eventSeq, at: Date.now(), type: type, data: data });
    if (eventLog.length > 200) eventLog.shift();
}

function audit(type, detail) {
    const line = JSON.stringify({
        at: new Date().toISOString(),
        type: type,
        ...(detail || {}),
    });
    eventLog.push(JSON.parse(line));
    if (eventLog.length > 500) eventLog.shift();
    try {
        if (auditPath) {
            fs.appendFileSync(auditPath, line + '\n');
        }
    } catch (e) {
        // Auditing must never break the agent loop.
    }
    return line;
}

function respondJson(res, status, body) {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(payload),
        'Cache-Control': 'no-store',
    });
    res.end(payload);
}

function readBody(req) {
    return new Promise(function (resolve, reject) {
        let chunks = [];
        let size = 0;
        req.on('data', function (chunk) {
            chunks.push(chunk);
            size += chunk.length;
            if (size > 512 * 1024) {
                reject(new Error('payload too large'));
                req.destroy();
                return;
            }
        });
        req.on('end', function () {
            resolve(Buffer.concat(chunks).toString('utf8'));
        });
        req.on('error', reject);
    });
}

/**
 * The per-chat memory pass, reached over the same loopback API as the chat. The app cannot start a
 * node process, so the request that runs one pass has to come from here.
 */
function chatMemoryPaths() {
    const root = coreRoot || process.cwd();
    return {
        coreDir: root,
        dataDir: path.join(root, 'data', 'stctrl-chat-memory'),
    };
}

/**
 * When the engine would try this chat again on its own, as a timestamp, or 0 when it would try
 * at the next dispatch.
 *
 * The rule lives in the engine and is read from there rather than copied, so the page cannot
 * promise a wait the pass does not actually keep.
 */
function retryAtOf(state) {
    try {
        return loadChatMemory().nextRetryAt(state, Date.now()) || 0;
    } catch (e) {
        return 0;
    }
}

function loadChatMemory() {
    // Shipped beside the runtime in the core package; a build without it reports honestly instead
    // of failing the whole request.
    return require(path.join(__dirname, 'chat-memory', 'engine.cjs'));
}

function loadChatMemoryScan() {
    return require(path.join(__dirname, 'chat-memory', 'scan.cjs'));
}

function loadChatMemoryStore() {
    return require(path.join(__dirname, 'chat-memory', 'store.cjs'));
}

function loadChatMemoryRetrieval() {
    return require(path.join(__dirname, 'chat-memory', 'retrieval.cjs'));
}


function loadChatMemoryLore() {
    return require(path.join(__dirname, 'chat-memory', 'lore.cjs'));
}

function loadChatMemorySemantic() {
    return require(path.join(__dirname, 'chat-memory', 'semantic.cjs'));
}

function loadChatMemoryModel() {
    return require(path.join(__dirname, 'chat-memory', 'model.cjs'));
}

function loadChatMemoryLedger() {
    return require(path.join(__dirname, 'chat-memory', 'ledger.cjs'));
}

function loadChatMemoryState() {
    return require(path.join(__dirname, 'chat-memory', 'state.cjs'));
}

function loadChatMemoryEntities() {
    return require(path.join(__dirname, 'chat-memory', 'entities.cjs'));
}

function loadChatMemoryEdits() {
    return require(path.join(__dirname, 'chat-memory', 'edits.cjs'));
}

function loadChatMemoryJournal() {
    return require(path.join(__dirname, 'chat-memory', 'journal.cjs'));
}

/**
 * A memory switch, live.
 *
 * Read per call, not captured at boot. `process.env` is filled once by the wrapper, so a switch
 * flipped in the console would do nothing until the app was restarted, and a consolidation asked
 * for in that window would get a 409 the page could not explain. The options file is written by
 * the app on every toggle, so reading it here makes the switch mean what it says.
 */
function memorySwitches() {
    return require(path.join(__dirname, 'chat-memory', 'core-opts.cjs')).state(__dirname);
}

/**
 * Resolves the chat a page request means. A chat is named by its file, which is only unique inside
 * one character's directory: two chats of the same card differ by file name, and two characters can
 * carry a chat of the same name (a copied file keeps it). Matching on the name alone would open —
 * and for delete and clear, edit — somebody else's memory, so the character id is part of the key.
 */
/**
 * Fills one chat's vector cache after a pass, in the background.
 *
 * A generation may spend only a fraction of a second on vectors, and one batch of eight floors
 * takes longer than that here — so a chat nobody has asked about yet has none, and recall runs on
 * words while the page reports the model as ready. The pass is the right moment to fill it: the chat
 * was just read end to end, and nobody is waiting on a reply. Rounds yield between batches so a
 * request that arrives mid-warm still gets served.
 */
let memoryWarmJob = { chatId: '', characterId: '', running: false, filled: 0, total: 0, startedAt: 0, error: '' };

/**
 * Fills one chat's vector cache, reporting progress as it goes.
 *
 * Started by the page, not by an archive pass: the work runs for tens of minutes on a long chat,
 * and a pass that begins it silently is a device getting hot for a reason nobody was told.
 */
function warmChatVectors(chatId, characterId) {
    try {
        if (memoryWarmJob.running) {
            return Promise.resolve({ ok: false, error: 'busy', chatId: memoryWarmJob.chatId });
        }
        const paths = chatMemoryPaths();
        const chat = findChatScope(paths.coreDir, chatId, characterId);
        if (!chat || !chat.fileName) return Promise.resolve({ ok: false, error: 'chat_not_found' });
        const dataRoot = path.dirname(paths.dataDir);
        memoryWarmJob = {
            chatId: chatId,
            characterId: chat.characterId,
            running: true,
            filled: 0,
            total: 0,
            startedAt: Date.now(),
            error: '',
        };
        return loadChatMemoryRetrieval().warmRecall(dataRoot, chat.fileName, {
            characterId: chat.characterId,
            coreRoot: paths.coreDir,
            onProgress: function (filled, total) {
                memoryWarmJob.filled = filled;
                memoryWarmJob.total = total;
            },
        }).then(function (filled) {
            memoryWarmJob.running = false;
            memoryWarmJob.filled = filled;
            return { ok: true, filled: filled, total: memoryWarmJob.total };
        }).catch(function (error) {
            memoryWarmJob.running = false;
            memoryWarmJob.error = error && error.message ? error.message : 'failed';
            return { ok: false, error: memoryWarmJob.error };
        });
    } catch (error) {
        memoryWarmJob.running = false;
        return Promise.resolve({ ok: false, error: 'failed' });
    }
}

// Chats waiting for a first index, worked through one at a time.
//
// A queue and not parallel runs: the work is CPU-bound, two passes would compete for the same
// cores, and asking for "all" is about not tapping nine times, not about finishing sooner.
//
// `batch` is what the page shows as one job. Without it the list is only ever the chat being
// indexed this second, so three finished chats look like they were never asked for and the
// reader has no way to tell "3 of 10 done" from "started over".
const warmQueue = {
    chats: [],
    running: false,
    active: null,
    batchTotal: 0,
    batchDone: [],
};

/** The last unattended index top-up, so "did it keep itself current" is answerable from outside. */
let lastFreshen = null;

// How far behind an index may be before opening its card is enough to close the gap. Reading the
// card is also the moment the gap becomes known, and a few dozen sentences cost seconds; a whole
// chat's worth costs minutes of CPU, which has to stay something the reader chose.
const AUTO_WARM_GAP = 240;

/**
 * Keeps an index that already exists current, without being asked.
 *
 * The newest floors are the ones a question is usually about, so an index that stops a few dozen
 * messages short degrades exactly the recall the reader installed it for. A chat with no vector
 * file is left alone: building one from nothing takes minutes of CPU and is the reader's call.
 */
function freshenIndex(chatId, characterId) {
    try {
        if (!chatId) return;
        const paths = chatMemoryPaths();
        const chat = findChatScope(paths.coreDir, chatId, characterId);
        if (!chat || !chat.fileName) return;
        const dataRoot = path.dirname(paths.dataDir);
        const retrieval = loadChatMemoryRetrieval();
        if (!retrieval.vectorStore.exists(dataRoot, chat.fileName, { coreRoot: paths.coreDir })) return;
        if (warmQueue.chats.some(function (row) { return row.chatId === chat.chatId; })) return;
        if (warmQueue.active && warmQueue.active.chatId === chat.chatId) return;
        if (memoryWarmJob && memoryWarmJob.running && memoryWarmJob.chatId === chat.chatId) return;
        warmQueue.chats.push({ chatId: chat.chatId, characterId: chat.characterId });
        // Recorded before the work starts: the top-up is often over in a second, and the only
        // way to tell "it kept itself current" from "it never ran" afterwards is this note.
        lastFreshen = { chatId: chat.chatId, characterId: chat.characterId, at: Date.now(), filled: 0, total: 0 };
        runWarmQueue(paths.coreDir, dataRoot).catch(function () {});
    } catch (error) {
        // An index that lags is not a reason for the pass that just succeeded to look failed.
    }
}

async function runWarmQueue(coreRoot, dataRoot) {
    if (warmQueue.running) return;
    warmQueue.running = true;
    try {
        while (warmQueue.chats.length) {
            const next = warmQueue.chats.shift();
            // Named while it is being worked on, not only once the job object exists: the gap
            // between two chats in a queue otherwise reads as "building…" with no subject.
            warmQueue.active = next;
            await warmChatVectors(next.chatId, next.characterId);
            warmQueue.batchDone.push({ chatId: next.chatId, characterId: next.characterId });
        }
    } finally {
        warmQueue.active = null;
        warmQueue.running = false;
    }
}
/** Starts a run and answers at once; the page polls the GET below for the numbers. */
async function handleMemoryWarm(req, res) {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch (e) { body = {}; }
    if (body && body.all === true) {
        const paths = chatMemoryPaths();
        const coreRoot = paths.coreDir;
        const dataRoot = path.dirname(paths.dataDir);
        const retrieval = loadChatMemoryRetrieval();
        const pending = loadChatMemoryScan().listChats(coreRoot).filter(function (chat) {
            // One stat per chat: "has a vector file" is cheap enough to answer for every chat on the
            // page, while "how many sentences" is a scan and belongs to the chat's own page.
            return chat.fileName
                && !retrieval.vectorStore.exists(dataRoot, chat.fileName, { coreRoot: coreRoot });
        });
        if (!pending.length) { respondJson(res, 200, { ok: true, queued: 0 }); return; }
        warmQueue.chats = pending.map(function (chat) {
            return { chatId: chat.chatId, characterId: chat.characterId };
        });
        // A fresh batch, so the finished list starts empty rather than carrying yesterday's.
        warmQueue.batchTotal = warmQueue.chats.length;
        warmQueue.batchDone = [];
        const queued = warmQueue.chats.length;
        runWarmQueue(coreRoot, dataRoot).catch(function () {});
        respondJson(res, 202, { ok: true, queued: queued });
        return;
    }
    const chatId = typeof body.chatId === 'string' ? body.chatId : '';
    if (!chatId) { respondJson(res, 400, { ok: false, error: 'chatId_required' }); return; }
    if (memoryWarmJob.running) {
        respondJson(res, 409, { ok: false, error: 'busy', chatId: memoryWarmJob.chatId });
        return;
    }
    const paths = chatMemoryPaths();
    const chat = findChatScope(paths.coreDir, chatId, typeof body.characterId === 'string' ? body.characterId : '');
    if (!chat) { respondJson(res, 404, { ok: false, error: 'chat_not_found' }); return; }
    // "Rebuild" has to mean it. Without this the button ran the same pass as "build", found every
    // sentence already cached, and returned in the same tick — the page showed nothing at all.
    if (body.force === true && chat.fileName) {
        const dataRoot = path.dirname(paths.dataDir);
        loadChatMemoryRetrieval().vectorStore.clear(dataRoot, chat.fileName, { coreRoot: paths.coreDir });
        // The vectors in memory outlive the file; leaving them makes the next count report the old
        // total and the pass exits before computing anything.
        loadChatMemorySemantic().resetCache();
    }
    // Answered before the run, not after it. The job takes tens of minutes on a long chat, and a
    // page that waits for the response sees nothing at all until it is over.
    warmChatVectors(chatId, typeof body.characterId === 'string' ? body.characterId : '')
        .catch(function () {});
    respondJson(res, 202, { ok: true, started: true, chatId: chatId });
}

/**
 * How much of one chat is vectorised, without starting anything.
 *
 * The total is the number of sentences this chat would put in the index — the only honest way to
 * say what a run costs before the reader commits to it. It is counted on demand rather than kept
 * in a file: a counter that drifts from the chat is worse than a hundred milliseconds.
 */
function handleMemoryWarmStatus(req, res) {
    const raw = String(req.url || '');
    const at = raw.indexOf('?');
    const params = new URLSearchParams(at >= 0 ? raw.slice(at + 1) : '');
    const chatId = params.get('chatId') || '';
    if (!chatId) {
        // No chat named: answer for all of them. This is what the list page reads to say how many
        // are left, and it stays cheap because each answer is one stat.
        const paths = chatMemoryPaths();
        const coreRoot = paths.coreDir;
        const dataRoot = path.dirname(paths.dataDir);
        const retrieval = loadChatMemoryRetrieval();
        respondJson(res, 200, {
            ok: true,
            running: warmQueue.running || memoryWarmJob.running,
            queued: warmQueue.chats.length,
            // The last top-up a pass triggered on its own. Reported because it usually finishes in
            // a second: without a note, "the index keeps itself current" and "the hook never fired"
            // look the same from the outside.
            lastFreshen: lastFreshen,
            // The chat the queue is on, and how far into it: without this the page can only say
            // "working", and a five-chat queue over twenty minutes looks frozen. Between two chats
            // the job object is already cleared, so the queue's own pointer answers instead.
            current: memoryWarmJob.running ? {
                chatId: memoryWarmJob.chatId || '',
                characterId: memoryWarmJob.characterId || '',
                filled: memoryWarmJob.filled || 0,
                total: memoryWarmJob.total || 0,
            } : (warmQueue.active ? {
                chatId: warmQueue.active.chatId || '',
                characterId: warmQueue.active.characterId || '',
                filled: 0,
                total: 0,
            } : null),
            chats: loadChatMemoryScan().listChats(coreRoot).map(function (chat) {
                return {
                    chatId: chat.chatId,
                    characterId: chat.characterId,
                    indexed: chat.fileName
                        ? retrieval.vectorStore.exists(dataRoot, chat.fileName, { coreRoot: coreRoot })
                        : false,
                };
            }),
        });
        return;
    }
    if (memoryWarmJob.running && memoryWarmJob.chatId === chatId) {
        respondJson(res, 200, {
            ok: true,
            running: true,
            filled: memoryWarmJob.filled,
            total: memoryWarmJob.total,
        });
        return;
    }
    const paths = chatMemoryPaths();
    const chat = findChatScope(paths.coreDir, chatId, params.get('characterId') || '');
    if (!chat || !chat.fileName) { respondJson(res, 404, { ok: false, error: 'chat_not_found' }); return; }
    const retrieval = loadChatMemoryRetrieval();
    const dataRoot = path.dirname(paths.dataDir);
    const coreRoot = paths.coreDir;
    let total = 0;
    try {
        const index = retrieval.indexFor(dataRoot, chat.fileName, {
            characterId: chat.characterId, coreRoot: coreRoot,
        });
        if (index) {
            // Counted the way the pass counts: repeats removed. Adding the raw lengths made a
            // finished chat report "filled 3,225 of 3,364" and read as never done.
            const counted = new Set();
            for (let position = 0; position < index.messages.length; position += 1) {
                for (const sentence of retrieval.vectorUnits(index, position)) {
                    if (counted.has(sentence)) continue;
                    counted.add(sentence);
                    total += 1;
                }
            }
        }
    } catch (error) {
        total = 0;
    }
    let stored = 0;
    try {
        stored = retrieval.vectorStore.count(dataRoot, chat.fileName, { coreRoot: coreRoot });
    } catch (error) {
        stored = 0;
    }
    const filled = Math.min(stored, total || stored);
    // A gap small enough to be cheap gets closed here, because nothing else would: the pass hook
    // only fires when an organise ran, and a chat that gains a message or two a day never crosses
    // the batching threshold, so its index would drift one turn at a time and never catch up.
    if (total && filled < total && total - filled <= AUTO_WARM_GAP) {
        freshenIndex(chatId, chat.characterId);
    }
    respondJson(res, 200, {
        ok: true,
        running: false,
        filled: filled,
        total: total,
    });
}

function findChatScope(coreDir, chatId, characterId) {
    if (!chatId) return null;
    const chats = loadChatMemoryScan().listChats(coreDir);
    const sameName = chats.filter(function (chat) { return chat.chatId === chatId; });
    if (characterId) {
        return sameName.find(function (chat) { return chat.characterId === characterId; }) || null;
    }
    // Without a character the caller only ever meant the single chat of that name.
    return sameName.length === 1 ? sameName[0] : null;
}

/** The unit store as the page renders it: every active slot plus the floor it became true. */
function unitStatePayload(slots) {
    const state = {
        source: 'units',
        location: null,
        time: null,
        present: [],
        people: [],
        items: [],
        wear: [],
        promises: [],
        relations: [],
    };
    for (const slot of slots) {
        const key = slot.key;
        const value = slot.value;
        if (key === 'location' || key === 'time') {
            state[key] = { text: String(value || ''), from: slot.from, to: slot.to, seen: slot.seen, conflict: slot.conflict };
        } else if (key === 'present') {
            state.present = (Array.isArray(value) ? value : []).map(function (name) {
                return { name: String(name), from: slot.from, to: slot.to, seen: slot.seen, conflict: slot.conflict };
            });
        } else if (key.indexOf('person:') === 0) {
            const person = value && typeof value === 'object' ? value : {};
            state.people.push({
                name: key.slice(7),
                relation: String(person.relation || ''),
                status: String(person.status || ''),
                from: slot.from,
                to: slot.to,
                seen: slot.seen,
                conflict: slot.conflict,
            });
        } else if (key.indexOf('item:') === 0) {
            const item = value && typeof value === 'object' ? value : {};
            state.items.push({
                name: key.slice(5),
                holder: String(item.holder || ''),
                from: slot.from,
                to: slot.to,
                seen: slot.seen,
                conflict: slot.conflict,
            });
        } else if (key.indexOf('wear:') === 0) {
            state.wear.push({
                who: key.slice(5),
                outfit: String(value || ''),
                from: slot.from,
                to: slot.to,
                seen: slot.seen,
                conflict: slot.conflict,
            });
        } else if (key.indexOf('promise:') === 0) {
            const promise = value && typeof value === 'object' ? value : {};
            state.promises.push({
                text: String(promise.text || ''),
                when: String(promise.when || ''),
                from: slot.from,
                to: slot.to,
                seen: slot.seen,
                conflict: slot.conflict,
            });
        } else if (key.indexOf('relation:') === 0) {
            const parts = key.slice(9).split('>');
            state.relations.push({
                a: parts[0],
                b: parts[1],
                label: String(value || ''),
                // The row is directional; the page prints it in the same words the prompt uses.
                reading: parts[0] + '是' + parts[1] + '的' + String(value || ''),
                from: slot.from,
                to: slot.to,
                seen: slot.seen,
                conflict: slot.conflict,
            });
        }
    }
    return state;
}

/** The rule ledger in the same shape, for a chat that has no model-maintained units yet. */
function ledgerStatePayload(ledger) {
    const state = {
        source: 'ledger',
        location: null,
        time: null,
        present: (ledger.present || []).map(function (name) { return { name: String(name), from: -1, to: -1 }; }),
        people: [],
        items: (ledger.items || []).map(function (item) {
            return { name: String(item.name || ''), holder: String(item.holder || ''), from: -1, to: -1 };
        }),
        wear: (ledger.wardrobe || []).map(function (row) {
            return { who: String(row.who || ''), outfit: String(row.outfit || ''), from: -1, to: -1 };
        }),
        promises: (ledger.promises || []).map(function (row) {
            return { text: String(row.text || ''), when: String(row.when || ''), from: -1, to: -1 };
        }),
        relations: (ledger.relations || []).map(function (row) {
            return {
                a: String(row.a || ''),
                b: String(row.b || ''),
                label: String(row.label || ''),
                from: -1,
                to: -1,
            };
        }),
    };
    return state;
}

/** The router's last injection, from disk when it survived a restart. */
function readLastInjection(dataDir) {
    try {
        const file = path.join(dataDir, 'last-injection.json');
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        return globalThis.__stctrlChatMemoryLast || null;
    }
}

const PROGRESS_STALE_MS = 5 * 60 * 1000;
// How long a chat stays out of the task list after the reader pressed stop. The pass may still be
// winding down for a while; reporting it as being read is what makes the stop look ignored.
const STOP_QUIET_MS = 10 * 60 * 1000;

/** A progress row older than the longest model call is a leftover from a killed process. */
function freshProgress(progress) {
    if (!progress || typeof progress !== 'object') return null;
    if (typeof progress.at !== 'number' || Date.now() - progress.at > PROGRESS_STALE_MS) return null;
    return progress;
}

/** Which source answers for recall vectors, and whether it answers right now. */
async function handleRecallStatus(res) {
    const paths = chatMemoryPaths();
    const semantic = loadChatMemorySemantic();
    try {
        if (!semantic.enabled(paths.coreDir)) {
            respondJson(res, 200, { ok: true, enabled: false, source: 'none' });
            return;
        }
        const info = await semantic.describe(paths.coreDir);
        respondJson(res, 200, Object.assign({ ok: true, enabled: true }, info));
    } catch (error) {
        // The page must still render: a status line that throws is worse than one that says
        // it could not tell.
        respondJson(res, 200, { ok: false, enabled: true, error: error.message });
    }
}

/** Read-only view: every chat, how far its memory has been brought up to date, and any error. */
function handleMemoryState(res) {
    const paths = chatMemoryPaths();
    const scan = loadChatMemoryScan();
    const store = loadChatMemoryStore();
    // Chats whose card or group is gone are read out of the list before anything else looks at
    // them: the tavern cannot open them, so a row for one is a row that leads nowhere. They stay
    // in the archive and are reported as orphans, which is where the cleanup for them lives.
    const owners = scan.liveOwners(paths.coreDir);
    const onDisk = scan.listChats(paths.coreDir);
    const chats = (owners ? onDisk.filter(function (chat) { return owners.has(chat.characterId); }) : onDisk)
        .map(function (chat) {
        const memory = store.readMemory(paths.dataDir, chat);
        const state = store.readState(paths.dataDir, chat);
    // What a pressed run would read, not what an unattended one waits for: the five-floor
    // batching rule belongs to the scheduler, and reporting it here made a chat with four new
    // floors say "up to date" while the button would have read them.
        const pending = scan.pendingRange(chat, state, { minSlice: 1 });
        // Open threads are left out of the coverage pair on both sides: they are shown in the state
        // block every turn and never carry cue words, so counting them would make full coverage
        // look like a permanent shortfall.
        const live = memory.entries.filter(function (entry) {
            return entry && !entry.retired && entry.kind !== 'open' && entry.text;
        });
        return {
            chatId: chat.chatId,
            characterId: chat.characterId,
            messageCount: chat.messageCount,
            // When the transcript itself last changed. The page needs it to tell "kept up with a
            // chat the reader is in" from "an archive nobody has opened since March": only the
            // first is worth a scheduled pass, and the difference is invisible from pending alone.
            lastMessageAt: chat.mtimeMs || 0,
            lastIndex: state.lastIndex,
            pending: pending ? pending.count : 0,
            restarted: pending ? pending.restarted : false,
            entries: memory.entries.length,
            // Rows that can be found by a paraphrase rather than only by a name they happen to
            // share. The page needs this number to say whether the archive is up to the current
            // prompt, which is otherwise invisible from the outside.
            cuedEntries: live.filter(function (entry) {
                return Array.isArray(entry.cues) && entry.cues.length > 0;
            }).length,
            liveEntries: live.length,
            // Rows that never say who they are about. Open threads are the bulk of them: prompt 10
            // asked for tags on facts and said nothing about threads, so those archives carry
            // hundreds of rows describing somebody's pending answer with no owner on them. The
            // page offers the light repair off this number, because a rewind reads the whole chat
            // and this costs one call per batch.
            untagged: memory.entries.filter(function (entry) {
                return entry && !entry.retired && entry.text
                    && (!Array.isArray(entry.tags) || entry.tags.length === 0);
            }).length,
            promptVersion: typeof memory.promptVersion === 'number' ? memory.promptVersion : 0,
            digestChars: (memory.digest || '').length,
            updatedAt: memory.updatedAt,
            lastError: state.lastError || '',
            failures: state.failures || 0,
            // The per-chat switch. Listed per row because the page shows it there and because a
            // row that omits it looks exactly like a chat nobody has organised yet.
            disabled: state.disabled === true,
            // Floors a pass stepped over. Not an error and not organised: the page names them, or
            // the chat reads as fully up to date while part of it was never read.
            skippedFloors: (Array.isArray(state.skipped) ? state.skipped : [])
                .reduce(function (sum, row) { return sum + (row.count || 0); }, 0),
            skippedFrom: Array.isArray(state.skipped) && state.skipped.length
                ? state.skipped[state.skipped.length - 1].from
                : -1,
            skippedTo: Array.isArray(state.skipped) && state.skipped.length
                ? state.skipped[state.skipped.length - 1].to
                : -1,
            skippedReason: Array.isArray(state.skipped) && state.skipped.length
                ? (state.skipped[state.skipped.length - 1].reason || '')
                : '',
            // When the pass itself saw the stop. Surfaced so the task card can say the request
            // arrived, instead of leaving "stopped" and "never reached" looking the same.
            stopSeenAt: state.lastStopSeenAt || 0,
            // Set while an unattended pass is sitting out the wait after a failure. Without it
            // the list cannot tell "waiting its turn" from "nothing ever ran", which is exactly
            // how a deliberate backoff was read as "automatic consolidation is broken".
            retryAt: retryAtOf(state),
            // A run killed before its finally block leaves the lease file behind. Reporting it as
            // busy made the page say a pass was still running long after nothing was, and the next
            // press answered busy for the same reason.
            busy: Boolean(state.lease && Date.now() - (state.lease.at || 0) < store.LEASE_TTL_MS),
            // The batch a pass is on right now. Written per chat and removed when the pass ends,
            // so the list can show which chat is being consolidated without opening it. A killed
            // process leaves the file behind, hence the age gate: a row that is old enough that no
            // model call could still be running is a leftover, not progress.
            progress: freshProgress(store.readProgress(paths.dataDir, chat.key)),
        };
    });
    let currentPromptVersion = 0;
    try {
        currentPromptVersion = loadChatMemory().PROMPT_VERSION || 0;
    } catch (e) {
        currentPromptVersion = 0;
    }
    // Sidecars left behind by chats that no longer exist. Reported, never removed here: the page
    // offers the cleanup as a button, and the cleanup moves files rather than deleting them.
    let orphans = [];
    try {
        orphans = store.listOrphans(paths.dataDir,
            new Set(chats.map(function (row) { return (row.characterId || '') + '/' + row.chatId; })));
    } catch (error) {
        orphans = [];
    }
    const liveTotal = chats.reduce(function (sum, row) { return sum + row.liveEntries; }, 0);
    const cuedTotal = chats.reduce(function (sum, row) { return sum + row.cuedEntries; }, 0);
    const archivedTotal = chats.reduce(function (sum, row) { return sum + row.entries; }, 0);
    respondJson(res, 200, {
        ok: true,
        // How much of the library can be reached by a paraphrase. Zero is not a failure — a chat
        // with no rows has nothing to cover — so the page reads the pair, not the one number.
        cueCoverage: { cued: cuedTotal, entries: liveTotal },
        // Memory whose chat was deleted. Kept apart from the chat list on purpose: it is not a
        // chat any more, and listing it there would put rows in front of a reader who cannot open
        // them.
        orphans: {
            count: orphans.length,
            bytes: orphans.reduce(function (sum, row) { return sum + (row.bytes || 0); }, 0),
            // Printed next to the clean button so the reader knows where the files go before the
            // press, and where to look for them afterwards.
            trashDir: path.join(paths.dataDir, 'trash'),
        },
        promptVersion: currentPromptVersion,
        // Nothing has been consolidated yet. The page says how to start rather than why it is
        // empty, because the reason differs per reader (fresh install, upgrade, or a library that
        // was cleared) while the next step is the same for all of them.
        emptyArchive: archivedTotal === 0 && chats.length > 0,
        chatMemoryEnabled: memorySwitches().memory,
        // Whether a model may be called at all. The console reads it back instead of trusting its
        // own switch, because the environment is what the pass and the protocol actually obey.
        modelTakeover: memorySwitches().agent,
        dataDir: paths.dataDir,
        // The router writes this on every generation it injects into; without it the page can
        // only show what was prepared, not whether the model ever received it.
        lastInjection: readLastInjection(paths.dataDir),
        // The batch in flight, if any: one entry because the engine runs one chat at a time.
        running: chats.reduce(function (best, row) {
            if (!row.progress) return best;
            return !best || (row.progress.at || 0) > (best.at || 0) ? row.progress : best;
        }, null),
        chats: chats,
    });
}

/** One chat's stored memory, including the rolling digest and how far the watermark got. */
/**
 * Moves the sidecars of deleted chats into a dated folder under the memory root.
 *
 * Nothing is unlinked: a reader who deleted a chat by mistake can put the files back with any file
 * manager, and the pass that follows would pick them up again. That is the only reason this is a
 * button and not something the scan does on its own — "the chat is gone" and "the drive was not
 * mounted" look identical from here.
 */
async function handleMemoryOrphanClean(req, res) {
    let body = {};
    try { body = JSON.parse(await readBody(req) || '{}'); } catch (e) { body = {}; }
    const purge = body && body.mode === 'purge';
    const paths = chatMemoryPaths();
    const scan = loadChatMemoryScan();
    const store = loadChatMemoryStore();
    let result;
    try {
        // The same notion of live the state report uses: a chat whose card is gone is not
        // chattable, so the count on the page includes it and this has to move it, or the button
        // reports fewer files than the row above it offered to clean.
        const owners = scan.liveOwners(paths.coreDir);
        const live = new Set(scan.listChats(paths.coreDir)
            .filter(function (chat) { return !owners || owners.has(chat.characterId); })
            .map(function (chat) {
                return (chat.characterId || '') + '/' + chat.chatId;
            }));
        const orphans = store.listOrphans(paths.dataDir, live);
        result = store.cleanOrphans(paths.dataDir, orphans, undefined, purge ? 'purge' : 'trash');
    } catch (error) {
        respondJson(res, 500, { ok: false, error: 'internal', detail: error.message });
        return;
    }
    respondJson(res, 200, {
        ok: true, moved: result.moved, bytes: result.bytes,
        folder: result.folder, mode: purge ? 'purge' : 'trash',
    });
}

/**
 * Recomputes one chat's circles from the rows already on disk and writes them back.
 *
 * The circles are normally written by the consolidation pass. An archive from before that feature
 * therefore keeps drawing its graph in the old order until the chat is consolidated again — the
 * reader updates, opens the graph, and nothing looks different. This runs the same function the
 * pass runs and touches nothing else: no model call, no row rewritten, no floors read.
 */
async function handleMemoryCommunitiesRebuild(req, res) {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch (e) { body = {}; }
    const paths = chatMemoryPaths();
    const store = loadChatMemoryStore();
    const chat = findChatScope(paths.coreDir, body.chatId, body.characterId);
    if (!chat) { respondJson(res, 404, { ok: false, error: 'chat_not_found' }); return; }
    const memory = store.readMemory(paths.dataDir, chat);
    if (!memory) { respondJson(res, 404, { ok: false, error: 'memory_not_found' }); return; }
    const communities = require(path.join(__dirname, 'chat-memory', 'communities.cjs'));
    const next = communities.attach(memory, Date.now());
    // The writer restores a missing field from the previous version, so "no circles this time"
    // has to be written as an explicit null: an empty group list left in place would keep the
    // last grouping that did exist, and the page would show circles for scenes already cleared.
    if (!next.communities
        || !Array.isArray(next.communities.groups)
        || next.communities.groups.length === 0) {
        next.communities = null;
    }
    store.writeMemory(paths.dataDir, chat, next);
    const groups = next.communities && Array.isArray(next.communities.groups)
        ? next.communities.groups
        : [];
    respondJson(res, 200, {
        ok: true,
        groups: groups.length,
        people: groups.reduce(function (sum, group) {
            return sum + (Array.isArray(group.members) ? group.members.length : 0);
        }, 0),
    });
}


/**
 * One question against the excerpt search, with the same settings the prompt uses: the people on
 * stage and the place decide the boost, so a test that skipped them would show a ranking the
 * reader never gets.
 */
function handleMemorySearch(req, res) {
    const paths = chatMemoryPaths();
    const q = req.url.indexOf('?');
    const params = new URLSearchParams(q >= 0 ? req.url.slice(q + 1) : '');
    const chatId = params.get('chatId');
    const characterId = params.get('characterId');
    const query = (params.get('q') || '').trim();
    if (!chatId) { respondJson(res, 400, { ok: false, error: 'chatId_required' }); return; }
    if (!query) { respondJson(res, 400, { ok: false, error: 'q_required' }); return; }
    const store = loadChatMemoryStore();
    const chat = findChatScope(paths.coreDir, chatId, characterId);
    if (!chat) { respondJson(res, 404, { ok: false, error: 'chat_not_found' }); return; }
    const memory = store.readMemory(paths.dataDir, chat);
    // Same source the prompt reads: units once the chat has them, the rule ledger until then.
    let stateView = null;
    try {
        const unitsModule = loadChatMemoryState();
        const slots = unitsModule.activeSlots(unitsModule.readUnits(paths.dataDir, chat).units);
        if (slots.length) stateView = unitStatePayload(slots);
    } catch (e) {
        stateView = null;
    }
    if (!stateView) {
        try {
            const ledger = loadChatMemoryLedger().extract(chat.messages);
            if (ledger) stateView = ledgerStatePayload(ledger);
        } catch (e) {
            stateView = null;
        }
    }
    const people = [];
    const addPerson = function (row) {
        // Both lists carry objects on newer archives and plain names on older ones; a name that
        // stays an object never reaches the boost, which reads strings only.
        const name = typeof row === 'string' ? row : (row && row.name);
        if (typeof name === 'string' && name.trim() && people.indexOf(name.trim()) < 0) {
            people.push(name.trim());
        }
    };
    if (stateView) {
        (Array.isArray(stateView.present) ? stateView.present : []).forEach(addPerson);
        (Array.isArray(stateView.people) ? stateView.people : []).forEach(addPerson);
    }
    const place = typeof (stateView && stateView.location) === 'string'
        ? stateView.location
        : ((stateView && stateView.location && stateView.location.text) || '');
    const retrieval = require(path.join(__dirname, 'chat-memory', 'retrieval.cjs'));
    const found = retrieval.snippets(path.join(paths.coreDir, 'data'), chat.fileName, query, {
        budgetChars: 1200,
        limit: 5,
        characterId: chat.characterId,
        people: people,
        place: place,
        forgotten: (Array.isArray(memory.forgotten) ? memory.forgotten : [])
            .map(function (row) { return row && row.topic ? row.topic : ''; })
            .filter(Boolean),
    });
    respondJson(res, 200, {
        ok: true,
        lines: found.lines || [],
        count: found.count || 0,
        people: people,
        place: place,
    });
}

/**
 * A recall check the page can run on demand: quote a few turns of this chat and see whether the
 * excerpt search puts them back. Local only — no model call, no archive writes, so it can run
 * while a pass is going and costs nothing.
 */
function handleMemoryProbe(req, res) {
    const paths = chatMemoryPaths();
    const q = req.url.indexOf('?');
    const params = new URLSearchParams(q >= 0 ? req.url.slice(q + 1) : '');
    const chatId = params.get('chatId');
    const characterId = params.get('characterId');
    if (!chatId) { respondJson(res, 400, { ok: false, error: 'chatId_required' }); return; }
    const chat = findChatScope(paths.coreDir, chatId, characterId);
    if (!chat) { respondJson(res, 404, { ok: false, error: 'chat_not_found' }); return; }
    const probe = require(path.join(__dirname, 'chat-memory', 'probe.cjs'));
    const result = probe.run({
        dataRoot: path.join(paths.coreDir, 'data'),
        fileName: chat.fileName,
        characterId: chat.characterId,
        messages: chat.messages,
        count: Number(params.get('count')) || undefined,
    });
    respondJson(res, 200, Object.assign({ ok: true }, result));
}

/**
 * The per-chat switch. Off is stored, not inferred: a chat with no archive yet looks the same as a
 * chat the reader switched off, and only one of them should be skipped by the next dispatch.
 *
 * Nothing is deleted when it is switched off — the archive stays on disk, and switching back on
 * resumes from the same watermark, which is what makes this a switch rather than a reset.
 */
async function handleMemoryDisabled(req, res) {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch (e) { body = {}; }
    const paths = chatMemoryPaths();
    const chat = findChatScope(paths.coreDir, body.chatId, body.characterId);
    if (!chat) { respondJson(res, 404, { ok: false, error: 'chat_not_found' }); return; }
    if (typeof body.disabled !== 'boolean') {
        respondJson(res, 400, { ok: false, error: 'disabled_required' });
        return;
    }
    const store = loadChatMemoryStore();
    const state = store.readState(paths.dataDir, chat);
    store.writeState(paths.dataDir, chat, Object.assign({}, state, {
        disabled: body.disabled,
    }));
    respondJson(res, 200, { ok: true, disabled: body.disabled });
}

function handleMemoryEntries(req, res) {
    const paths = chatMemoryPaths();
    const q = req.url.indexOf('?');
    const params = new URLSearchParams(q >= 0 ? req.url.slice(q + 1) : '');
    const chatId = params.get('chatId');
    const characterId = params.get('characterId');
    if (!chatId) { respondJson(res, 400, { ok: false, error: 'chatId_required' }); return; }
    const scan = loadChatMemoryScan();
    const store = loadChatMemoryStore();
    const chat = findChatScope(paths.coreDir, chatId, characterId);
    if (!chat) { respondJson(res, 404, { ok: false, error: 'chat_not_found' }); return; }
    const memory = store.readMemory(paths.dataDir, chat);
    const state = store.readState(paths.dataDir, chat);
    const pending = scan.pendingRange(chat, state, { minSlice: 1 });
    // The page shows the same state the prompt gets: the model-maintained units when the chat has
    // them, the rule ledger only while it does not. Rendering the ledger once units existed was
    // what made the card disagree with what the model was reading.
    let stateView = null;
    let unitsForPage = [];
    try {
        const unitsModule = loadChatMemoryState();
        unitsForPage = unitsModule.readUnits(paths.dataDir, chat).units;
        const slots = unitsModule.activeSlots(unitsForPage);
        if (slots.length) stateView = unitStatePayload(slots);
    } catch (e) {
        stateView = null;
    }
    if (!stateView) {
        try {
            const ledger = loadChatMemoryLedger().extract(chat.messages);
            if (ledger) stateView = ledgerStatePayload(ledger);
        } catch (e) {
            stateView = null;
        }
    }
    // What a rewind would have to read: rows the current version wrote, and the floor they begin
    // at. The page uses it to say whether the button costs the whole chat or only its head.
    const spread = loadChatMemory().versionSpread(memory);
    let firstFresh = Infinity;
    for (const key of ['entries', 'events', 'scenes', 'attributes']) {
        for (const row of Array.isArray(memory[key]) ? memory[key] : []) {
            if (!row || row.retired === true || row.pinned === true || row.source === 'manual') continue;
            if (row.v !== loadChatMemory().PROMPT_VERSION) continue;
            if (typeof row.from === 'number' && row.from < firstFresh) firstFresh = row.from;
        }
    }
    // Zero means "no tail to keep": the rewind has to read the chat from the first floor.
    const rebuildFrom = firstFresh === Infinity ? 0 : firstFresh;
    respondJson(res, 200, {
        ok: true,
        chatId: chat.chatId,
        characterId: chat.characterId,
        messageCount: chat.messageCount,
        currentRows: spread.current,
        staleRows: spread.stale,
        rebuildFrom: rebuildFrom,
        lastIndex: state.lastIndex,
        pending: pending ? pending.count : 0,
        restarted: pending ? pending.restarted : false,
        lastError: state.lastError || '',
        failures: state.failures || 0,
        retryAt: retryAtOf(state),
        progress: freshProgress(store.readProgress(paths.dataDir, chat.key)),
        updatedAt: memory.updatedAt,
        // The temporary network of the last generated turn: node id to heat. The map draws it as
        // "what the model is holding right now", so it travels with the detail, not the chat list.
        hot: state.hot && typeof state.hot === 'object' ? state.hot : {},
        digest: memory.digest || '',
        arcs: (memory.arcs || []).map(function (arc) {
            return { text: arc.text || '', from: arc.from, to: arc.to, at: arc.at || 0 };
        }),
        summaries: (memory.summaries || []).map(function (row) {
            return { text: row.text || '', from: row.from, to: row.to, at: row.at || 0 };
        }),
        state: stateView,
        // What the character's world book calls its cast, and which book it came from. Reported
        // because a missing pair is invisible from the outside: the answer just misses, and nothing
        // says the title was never tied to a name.
        lore: (function () {
            try {
                const cast = loadChatMemoryLore().knownPeople(memory);
                return loadChatMemoryLore().aliasesFor(paths.coreDir, chat.characterId, cast);
            } catch (error) {
                return null;
            }
        })(),
        // Which characters the archive puts in one circle. The map draws it and says "not computed
        // yet" when it is missing, which is what it said forever while this field was never sent:
        // the rebuild ran, wrote the file, and the page still showed the old notice.
        communities: memory.communities && typeof memory.communities === 'object'
            ? memory.communities
            : null,
        // The chat's own vocabulary: pairs of names that mean one person. Exposed because a
        // missing pair is invisible from the outside — the reader types a title, the answer misses,
        // and nothing anywhere says the archive never learned that the title and the name are one.
        bridges: Array.isArray(memory.bridges) ? memory.bridges : [],
        // Retired rows stay on disk as history but are not part of what the chat remembers: the
        // page lists current memory, and deleting a retired row would change nothing the model sees.
        entries: memory.entries.filter(function (entry) {
            return entry && entry.retired !== true;
        }).map(function (entry) {
            return {
                id: entry.id,
                text: entry.text,
                tags: entry.tags || [],
                kind: entry.kind || 'fact',
                // A pinned row is never retired by a pass and always goes into the prompt first.
                pinned: entry.pinned === true,
                // Importance and reuse: the map and the entry sheet show how much a row matters
                // and whether the prompt has been drawing on it.
                salience: entry.salience || 1,
                cues: entry.cues || [],
                hits: entry.hits || 0,
                lastHit: typeof entry.lastHit === 'number' ? entry.lastHit : -1,
                from: typeof entry.from === 'number' ? entry.from : -1,
                to: typeof entry.to === 'number' ? entry.to : -1,
                createdAt: entry.createdAt || 0,
            };
        }),
        // What the last few changes were, newest first, so the page can say what a pass dropped
        // and offer to put it back. Without this the only visible effect of an edit was a row
        // disappearing.
        journal: (function () {
            try {
                return loadChatMemoryJournal().recent(memory, 8).map(function (row) {
                    return {
                        at: row.at || 0,
                        action: row.action || '',
                        summary: row.summary || '',
                    };
                });
            } catch (e) {
                return [];
            }
        })(),
        // Topics the reader asked to forget: the pass refuses to write them again.
        forgotten: (memory.forgotten || []).map(function (row) {
            return { topic: row.topic || '', at: row.at || 0 };
        }),
        events: (memory.events || []).map(function (event) {
            return {
                text: event.text || '',
                when: event.when || '',
                who: event.who || [],
                cause: event.cause || '',
                effect: event.effect || '',
                from: typeof event.from === 'number' ? event.from : -1,
                to: typeof event.to === 'number' ? event.to : -1,
            };
        }),
        scenes: (memory.scenes || []).map(function (scene) {
            return {
                from: scene.from,
                to: scene.to,
                location: scene.location || '',
                date: scene.date || '',
                time: scene.time || '',
                present: scene.present || [],
                entered: scene.entered || [],
                left: scene.left || [],
                summary: scene.summary || '',
                event: scene.event || '',
                quote: scene.quote || '',
            };
        }),
        attributes: (memory.attributes || []).map(function (row) {
            return {
                subject: row.subject || '',
                predicate: row.predicate || '',
                value: row.value || '',
                from: row.from,
                to: row.to,
                seen: typeof row.seen === 'number' ? row.seen : row.from,
                confidence: typeof row.confidence === 'number' ? row.confidence : 0.8,
            };
        }),
        entities: (function () {
            try {
                return loadChatMemoryEntities().build({
                    units: unitsForPage || [],
                    scenes: memory.scenes,
                    attributes: memory.attributes,
                    entries: memory.entries,
                });
            } catch (e) {
                return [];
            }
        })(),
    });
}

/**
 * The chat turns behind one stored row. The page can say which floor a value started at, but a
 * reader who doubts it wants the line it came from; this reads the chat file the memory was built
 * from instead of keeping a second copy of the transcript.
 */
function handleMemorySources(req, res) {
    const paths = chatMemoryPaths();
    const q = req.url.indexOf('?');
    const params = new URLSearchParams(q >= 0 ? req.url.slice(q + 1) : '');
    const chatId = params.get('chatId');
    const characterId = params.get('characterId');
    const from = Number(params.get('from'));
    const to = Number(params.get('to'));
    if (!chatId) { respondJson(res, 400, { ok: false, error: 'chatId_required' }); return; }
    if (!Number.isFinite(from) || from < 0) { respondJson(res, 400, { ok: false, error: 'from_required' }); return; }
    const chat = findChatScope(paths.coreDir, chatId, characterId);
    if (!chat) { respondJson(res, 404, { ok: false, error: 'chat_not_found' }); return; }
    const turns = sourceTurnsFor(chat, from, to);
    respondJson(res, 200, { ok: true, from: from, to: turns.to, messages: turns.messages });
}

/**
 * The original chat lines for a floor range, shared by the memory page and the agent's
 * memory_sources tool. A row that has been open for a long time (reaction-written slots) can
 * cover thousands of turns; callers show the window the value started in, not the whole range.
 */
function sourceTurnsFor(chat, from, to) {
    const end = Number.isFinite(to) && to >= from
        ? Math.min(to, from + 7, chat.messages.length - 1)
        : Math.min(from, chat.messages.length - 1);
    const messages = [];
    for (let index = from; index <= end && index < chat.messages.length; index += 1) {
        const message = chat.messages[index];
        messages.push({
            index: index + 1,
            speaker: message.role === 'user' ? '读者' : (message.name || chat.characterId),
            text: String(message.text || '').slice(0, 600),
        });
    }
    return { to: end, messages: messages };
}

/** Removes one entry the reader no longer wants; the rest of the chat's memory stays. */
function handleMemoryDeleteEntry(req, res) {
    const paths = chatMemoryPaths();
    const q = req.url.indexOf('?');
    const params = new URLSearchParams(q >= 0 ? req.url.slice(q + 1) : '');
    const chatId = params.get('chatId');
    const characterId = params.get('characterId');
    const id = params.get('id');
    if (!chatId || !id) { respondJson(res, 400, { ok: false, error: 'chatId_and_id_required' }); return; }
    const store = loadChatMemoryStore();
    const chat = findChatScope(paths.coreDir, chatId, characterId);
    if (!chat) { respondJson(res, 404, { ok: false, error: 'chat_not_found' }); return; }
    const memory = store.readMemory(paths.dataDir, chat);
    const at = memory.entries.findIndex(function (entry) { return entry.id === id; });
    if (at < 0) {
        respondJson(res, 404, { ok: false, error: 'entry_not_found' });
        return;
    }
    const kept = memory.entries.filter(function (entry) { return entry.id !== id; });
    // Logged, not just removed: a row deleted by mistake is otherwise unrecoverable, and the
    // only way back is clearing the chat and paying for a full re-read.
    const next = loadChatMemoryJournal().record(Object.assign({}, memory, { entries: kept }), {
        action: 'delete',
        summary: '删除了一条记忆：' + String(memory.entries[at].text || '').slice(0, 24),
        payload: { entries: [{ index: at, entry: memory.entries[at] }] },
    });
    store.writeMemory(paths.dataDir, chat, next);
    respondJson(res, 200, { ok: true, remaining: kept.length });
}

/**
 * Marks a row settled, or puts it back as a hanging question.
 *
 * The classification comes from the pass, one slice at a time, and a reader who can see the whole
 * chat corrects it in one tap. Settling matters most: an open row rides in the prompt as pending.
 */
async function handleMemorySettle(req, res) {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch (e) { body = {}; }
    const paths = chatMemoryPaths();
    const store = loadChatMemoryStore();
    const chat = findChatScope(paths.coreDir, body.chatId, body.characterId);
    if (!chat) { respondJson(res, 404, { ok: false, error: 'chat_not_found' }); return; }
    const ids = Array.isArray(body.ids) ? body.ids.map(String) : (body.id ? [String(body.id)] : []);
    if (!ids.length) { respondJson(res, 400, { ok: false, error: 'id_required' }); return; }
    const memory = store.readMemory(paths.dataDir, chat);
    const result = loadChatMemoryEdits().setKind(memory, ids, body.open === true ? 'open' : 'fact');
    if (!result.changed) { respondJson(res, 200, { ok: true, changed: 0 }); return; }
    store.writeMemory(paths.dataDir, chat, result.memory);
    respondJson(res, 200, { ok: true, changed: result.changed });
}

/** Holds one row still, or lets it go. A pin is the reader saying a fact must not be lost. */
async function handleMemoryPin(req, res) {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch (e) { body = {}; }
    const paths = chatMemoryPaths();
    const store = loadChatMemoryStore();
    const chat = findChatScope(paths.coreDir, body.chatId, body.characterId);
    if (!chat) { respondJson(res, 404, { ok: false, error: 'chat_not_found' }); return; }
    const ids = Array.isArray(body.ids) ? body.ids.map(String) : (body.id ? [String(body.id)] : []);
    if (!ids.length) { respondJson(res, 400, { ok: false, error: 'id_required' }); return; }
    const memory = store.readMemory(paths.dataDir, chat);
    const result = loadChatMemoryEdits().setPinned(memory, ids, body.pinned !== false);
    if (!result.changed) { respondJson(res, 200, { ok: true, changed: 0 }); return; }
    store.writeMemory(paths.dataDir, chat, result.memory);
    respondJson(res, 200, { ok: true, changed: result.changed });
}

/**
 * Adds a row the reader wrote themselves.
 *
 * The pass can only file what the model noticed, and a detail the model passes over is gone for
 * good — the one gap a reader cannot close from the page. This is the page's way in: one sentence,
 * three to five words a later question might use, and nothing else. The row is pinned and marked
 * manual so neither the pass nor a rewind can take it back.
 */
async function handleMemoryAddEntry(req, res) {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch (e) { body = {}; }
    const paths = chatMemoryPaths();
    const store = loadChatMemoryStore();
    const chat = findChatScope(paths.coreDir, body.chatId, body.characterId);
    if (!chat) { respondJson(res, 404, { ok: false, error: 'chat_not_found' }); return; }
    const text = String(body.text || '').trim().slice(0, 400);
    if (!text) { respondJson(res, 400, { ok: false, error: 'text_required' }); return; }
    const memory = store.readMemory(paths.dataDir, chat);
    const entries = Array.isArray(memory.entries) ? memory.entries : [];
    // The same sentence twice is two rows competing for one seat in the prompt. Answering with the
    // row that already exists is what the page can act on; refusing would look like a failure.
    const existing = entries.find(function (row) {
        return row && String(row.text || '').trim() === text;
    });
    if (existing) {
        respondJson(res, 200, { ok: true, changed: 0, id: existing.id || '' });
        return;
    }
    const cues = (Array.isArray(body.cues) ? body.cues : [])
        .map(function (cue) { return String(cue || '').trim().slice(0, 12); })
        .filter(Boolean)
        .slice(0, 6);
    const row = {
        id: crypto.randomBytes(6).toString('hex'),
        text: text,
        tags: Array.isArray(body.tags) ? body.tags.map(String).slice(0, 6) : [],
        salience: 3,
        cues: cues,
        kind: 'fact',
        // No floor: the row did not come from a message, so an edit behind it cannot invalidate it.
        source: 'manual',
        pinned: true,
        createdAt: Date.now(),
    };
    store.writeMemory(paths.dataDir, chat, Object.assign({}, memory, {
        entries: entries.concat([row]),
    }));
    respondJson(res, 200, { ok: true, changed: 1, id: row.id });
}

/**
 * Forgets a topic: every row that names it, the attributes about it, the turning points it took
 * part in, and its mentions inside the digest and the scenes. The topic also goes on a list the
 * pass consults, so the next slice cannot put it back.
 */
async function handleMemoryForget(req, res) {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch (e) { body = {}; }
    const paths = chatMemoryPaths();
    const store = loadChatMemoryStore();
    const chat = findChatScope(paths.coreDir, body.chatId, body.characterId);
    if (!chat) { respondJson(res, 404, { ok: false, error: 'chat_not_found' }); return; }
    const topic = String(body.topic || '').trim();
    if (!topic) { respondJson(res, 400, { ok: false, error: 'topic_required' }); return; }
    const memory = store.readMemory(paths.dataDir, chat);
    const result = loadChatMemoryEdits().forgetTopic(memory, topic);
    if (!result.removed) {
        respondJson(res, 400, { ok: false, error: result.reason || 'nothing_matched' });
        return;
    }
    const stateModule = loadChatMemoryState();
    const slots = stateModule.forgetUnits(
        stateModule.readUnits(paths.dataDir, chat).units,
        topic,
    );
    const removed = Object.assign({}, result.removed, { units: slots.changed });
    if (result.reason === 'nothing_matched') {
        // The rows may match nothing while a slot still names the topic — a name kept alive by
        // "who is in the room" is exactly the case a row-shaped forget misses.
        if (slots.changed) {
            stateModule.writeUnits(paths.dataDir, chat, slots.units);
            respondJson(res, 200, { ok: true, topic: topic, removed: removed });
            return;
        }
        respondJson(res, 200, { ok: false, error: 'nothing_matched', topic: topic, removed: removed });
        return;
    }
    store.writeMemory(paths.dataDir, chat, result.memory);
    if (slots.changed) stateModule.writeUnits(paths.dataDir, chat, slots.units);
    respondJson(res, 200, { ok: true, topic: topic, removed: removed });
}

/** Takes the last change back: one press, one step, whatever that step was. */
async function handleMemoryUndo(req, res) {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch (e) { body = {}; }
    const paths = chatMemoryPaths();
    const store = loadChatMemoryStore();
    const chat = findChatScope(paths.coreDir, body.chatId, body.characterId);
    if (!chat) { respondJson(res, 404, { ok: false, error: 'chat_not_found' }); return; }
    const memory = store.readMemory(paths.dataDir, chat);
    const result = loadChatMemoryJournal().undo(memory);
    if (result.stale) {
        // The record named an archive that has been rebuilt since. It is dropped from the log —
        // leaving it would offer the same impossible undo on every press — and the page says why
        // instead of claiming a change it did not make.
        store.writeMemory(paths.dataDir, chat, result.memory);
        respondJson(res, 200, { ok: false, error: 'stale_undo' });
        return;
    }
    if (!result.undone) { respondJson(res, 200, { ok: false, error: 'nothing_to_undo' }); return; }
    store.writeMemory(paths.dataDir, chat, result.memory);
    respondJson(res, 200, {
        ok: true,
        undone: {
            action: result.undone.action || '',
            summary: result.undone.summary || '',
        },
    });
}

/**
 * Forgets one chat entirely: the entries and the digest go, and the watermark resets so the next
 * pass reads the chat from the beginning instead of continuing after deleted text.
 */
function handleMemoryClearChat(req, res) {
    const paths = chatMemoryPaths();
    const q = req.url.indexOf('?');
    const params = new URLSearchParams(q >= 0 ? req.url.slice(q + 1) : '');
    const chatId = params.get('chatId');
    const characterId = params.get('characterId');
    if (!chatId) { respondJson(res, 400, { ok: false, error: 'chatId_required' }); return; }
    const store = loadChatMemoryStore();
    const chat = findChatScope(paths.coreDir, chatId, characterId);
    if (!chat) { respondJson(res, 404, { ok: false, error: 'chat_not_found' }); return; }
    const memory = store.readMemory(paths.dataDir, chat);
    // Everything the archive learned, not only the rows the page lists: the vocabulary pairs, the
    // undo log and the forget list all describe rows that are about to stop existing, and keeping
    // them lets "undo" bring the cleared content back.
    store.writeMemory(paths.dataDir, chat, Object.assign({}, memory, {
        digest: '',
        entries: [],
        events: [],
        scenes: [],
        attributes: [],
        summaries: [],
        arcs: [],
        bridges: [],
        journal: [],
        forgotten: [],
        communities: null,
        // A pass that started before this call is holding work for the archive being cleared;
        // the bump is how it finds out that its result belongs to nothing.
        epoch: (memory.epoch || 0) + 1,
        updatedAt: 0,
    }));
    // The units are the model's half of the same memory: leaving them behind would keep the state
    // card populated after the reader asked for a clean slate.
    try {
        loadChatMemoryState().writeUnits(paths.dataDir, chat, []);
    } catch (e) {
        // A missing units file is already a clean slate.
    }
    const state = store.readState(paths.dataDir, chat);
    // `hashes` is what decides whether the next pass rebuilds: keeping them means the archive is
    // "already read up to the end" while holding nothing, so a clear would never rebuild until the
    // chat grew. The heat map and the stepped-over ranges describe the same dead rows.
    store.writeState(paths.dataDir, chat, Object.assign({}, state, {
        lastIndex: -1,
        lastHash: '',
        lastPrefixHash: '',
        integrity: '',
        lastError: '',
        failures: 0,
        hashes: [],
        hot: {},
        skipped: [],
    }));
    respondJson(res, 200, { ok: true });
}

/**
 * Reads a rewound chat to the end, one bounded dispatch after another.
 *
 * A single dispatch stops after a few batches so a request stays bounded, which is right for a
 * request and wrong for this: the archive was emptied on purpose, and stopping three batches in
 * leaves the chat with less than it started with and nothing scheduled to finish it. Rounds stop
 * on the first failure — a provider that refuses should not be asked forty times at full price —
 * and on a cap, after which the backlog is visible on the page as pending floors.
 */
/**
 * Moves the watermark over the floors an incremental rebuild kept.
 *
 * The kept rows already describe everything from the stop floor on. Leaving the watermark at the
 * boundary would make the next ordinary pass read those floors again and write the same rows a
 * second time, which is exactly the cost the boundary exists to avoid.
 */
function finishIncremental(chat, state) {
    const paths = chatMemoryPaths();
    const store = loadChatMemoryStore();
    const scan = loadChatMemoryScan();
    // Same tail rule as a normal pass: the newest exchange is never summarised.
    const lastProcessable = Math.max(0, chat.messageCount - 3);
    const jumped = scan.nextState(chat, state, lastProcessable);
    delete jumped.rebuildStopAt;
    store.writeState(paths.dataDir, chat, jumped);
}

async function finishRebuild(chatId, characterId) {
    const paths = chatMemoryPaths();
    const store = loadChatMemoryStore();
    const chat = findChatScope(paths.coreDir, chatId, characterId);
    for (let round = 0; round < REBUILD_ROUNDS; round += 1) {
        // A rewind is the most expensive thing this page can start, so the stop has to reach it
        // between rounds as well as between passes.
        if (chat && store.takeCancel(paths.dataDir, chat)) return;
        let result;
        try {
            result = await performMemoryRun(chatId, characterId, 1, true, true);
        } catch (error) {
            return;
        }
        if (!result || !result.ok) return;
        const report = result.report || {};
        if ((report.failed || 0) > 0) return;
        // A bounded rewind is done the moment the pass reaches its stop floor: everything after it
        // is already written, so the watermark jumps there instead of reading those floors again.
        const fresh = findChatScope(paths.coreDir, chatId, characterId);
        if (fresh) {
            const now = store.readState(paths.dataDir, fresh);
            const stopAt = now.rebuildStopAt;
            const reached = typeof now.lastIndex === 'number' ? now.lastIndex : -1;
            if (typeof stopAt === 'number' && reached >= stopAt) {
                finishIncremental(fresh, now);
                return;
            }
        }
        if (!(report.remaining > 0)) return;
    }
}

// Chats whose archive is being rebuilt right now. In memory on purpose: the mark only has to
// outlive the run it names, and a file would keep claiming "rebuild" after a crash for as long as
// nobody cleaned it up.
const rebuildingChats = new Set();

/**
 * Every memory job the runtime is currently doing, in one answer.
 *
 * The page behind the task island is a list of what is running — passes, rebuilds, an index
 * build — and those three live in different places. Reading them apart would make the page know
 * how each one is stored; reading them here keeps that knowledge on this side.
 */
function handleMemoryTasks(res) {
    const paths = chatMemoryPaths();
    const store = loadChatMemoryStore();
    const now = Date.now();
    const tasks = [];
    loadChatMemoryScan().listChats(paths.coreDir).forEach(function (chat) {
        const state = store.readState(paths.dataDir, chat);
        const held = state.lease && state.lease.owner
            && now - (state.lease.at || 0) < store.LEASE_TTL_MS;
        const progress = store.readProgress(paths.dataDir, chat);
        // A lease outlives the batch it was taken for, so a fresh progress file is the better
        // witness of "a pass is working on this chat this second". A file written before this
        // process started is the residue of a pass that was killed with it, not work in progress.
        const live = progress && (progress.at || 0) >= BOOT_AT
            && now - (progress.at || 0) < store.LEASE_TTL_MS;
        // A recent stop is the reader's answer to "is this running", and it outlasts the lease on
        // purpose: the lease is held until the pass finishes winding down, so keying on it alone
        // kept the row reading as in-progress after the reader had already stopped it.
        if (typeof state.stoppedAt === 'number' && now - state.stoppedAt < STOP_QUIET_MS) return;
        // A stop that has been asked for is the reader's answer to "is this running". Counting the
        // lease anyway kept the row reading as in-progress for the whole wind-down, and a label
        // that says a stopped pass is still going is worse than saying nothing.
        let stopping = false;
        try { stopping = store.peekCancel(paths.dataDir, chat) === true; } catch (e) { stopping = false; }
        if (!held && !live) return;
        if (stopping) return;
        const row = progress || {};
        const from = typeof row.from === 'number' ? row.from : -1;
        const to = typeof row.to === 'number' ? row.to : -1;
        tasks.push({
            kind: rebuildingChats.has(chat.characterId + '/' + chat.chatId)
                ? 'rebuild'
                : 'organize',
            chatId: chat.chatId,
            characterId: chat.characterId,
            key: chat.key,
            messageCount: chat.messageCount,
            phase: row.phase || 'starting',
            batch: row.batch || 0,
            from: from,
            to: to,
            count: row.count || 0,
            // How far the watermark has come, against the transcript: the only progress pair that
            // exists before the first batch reports one.
            done: Math.max(0, (state.lastIndex || 0) + 1),
            total: chat.messageCount,
            startedAt: row.at || (state.lease && state.lease.at) || 0,
        });
    });
    // The batch, as one job. Without it the list only ever shows the chat being indexed this
    // second: three finished chats vanish the moment the fourth starts, and a reader who asked for
    // ten has no way to see that three of them are done.
    if (warmQueue.running && warmQueue.batchTotal > 0) {
        tasks.push({
            kind: 'index-batch',
            chatId: '',
            characterId: '',
            messageCount: 0,
            phase: 'indexing',
            batch: 0,
            from: -1,
            to: -1,
            count: warmQueue.chats.length,
            done: warmQueue.batchDone.length,
            total: warmQueue.batchTotal,
            startedAt: 0,
            queued: warmQueue.chats.length,
        });
    }
    if (memoryWarmJob.running) {
        tasks.push({
            kind: 'index',
            chatId: memoryWarmJob.chatId,
            characterId: memoryWarmJob.characterId,
            messageCount: 0,
            phase: 'embedding',
            batch: 0,
            from: -1,
            to: -1,
            count: 0,
            done: memoryWarmJob.filled || 0,
            total: memoryWarmJob.total || 0,
            startedAt: memoryWarmJob.startedAt || 0,
            queued: warmQueue.chats.length,
        });
    }
    respondJson(res, 200, { ok: true, tasks: tasks });
}

/**
 * Rewinds an archive so the chat is read again under the current prompt, keeping what the reader
 * decided.
 *
 * A pass only ever appends, so an archive written under an older prompt keeps that prompt's
 * judgement about what was worth writing — for a chat that predates the change, forever. The two
 * kinds of row have to be told apart while rewinding: what the model wrote can be derived again
 * from the same transcript, and what the reader wrote, pinned, or asked to forget cannot. Keeping
 * them is the difference between rebuilding an archive and clearing it.
 */
function handleMemoryRebuild(req, res) {
    return handleMemoryRebuildAsync(req, res);
}

/**
 * The rewind and the reading that follows it, with one gate in front.
 *
 * Everything here happens before the archive is emptied, because the emptying is the part that
 * cannot be undone: a chat whose model cannot be reached would come back with the entries gone
 * and nothing written in their place. One short call settles that first.
 */
async function handleMemoryRebuildAsync(req, res) {
    const paths = chatMemoryPaths();
    const q = req.url.indexOf('?');
    const params = new URLSearchParams(q >= 0 ? req.url.slice(q + 1) : '');
    const chatId = params.get('chatId');
    const characterId = params.get('characterId');
    if (!chatId) { respondJson(res, 400, { ok: false, error: 'chatId_required' }); return; }
    const store = loadChatMemoryStore();
    const chat = findChatScope(paths.coreDir, chatId, characterId);
    if (!chat) { respondJson(res, 404, { ok: false, error: 'chat_not_found' }); return; }
    // Without a model there is no reading to follow the rewind, and rewinding anyway would leave
    // the chat with less than it had: the rules-only mode derives what it can from the text.
    if (!memorySwitches().agent) {
        // The page shows this sentence as-is, so it names the switch the reader has to find.
        respondJson(res, 409, {
            ok: false,
            error: 'local_only',
            detail: '模型接管是关的：先到「用模型整理」里打开，再重新整理。',
        });
        return;
    }
    // The in-flight pass holds work for the archive this call is about to empty. Its epoch check
    // would throw the result away, but it would also keep the lease, so the pass this call starts
    // would find the chat locked and quietly do nothing — the archive would sit empty until the
    // next scheduled dispatch.
    const held = store.readLease(paths.dataDir, chat.key);
    if (held && Date.now() - held.at < store.LEASE_TTL_MS) {
        const mins = Math.max(1, Math.ceil((store.LEASE_TTL_MS - (Date.now() - held.at)) / 60000));
        respondJson(res, 409, {
            ok: false,
            error: 'busy',
            detail: '上一次整理还没结束：等它停下再来，最多 ' + mins + ' 分钟。',
        });
        return;
    }
    // Whether the model answers, asked before anything is thrown away. The rewind below keeps
    // only pinned and hand-written rows; if the pass that follows cannot call a model, the rest
    // is gone for good and the reader is left with a chat that has no memory at all. A refusal
    // here costs one short call and leaves the archive exactly as it was.
    let modelModule;
    try {
        modelModule = loadChatMemoryModel();
    } catch (e) {
        respondJson(res, 500, { ok: false, error: 'model_unavailable', detail: e.message });
        return;
    }
    const probe = await modelModule.probeModel(modelModule.resolveMemoryModel(paths.coreDir));
    if (!probe.ok) {
        respondJson(res, 502, {
            ok: false,
            error: 'model_unreachable',
            detail: probe.detail + '记忆没有改动。',
        });
        return;
    }
    const memory = store.readMemory(paths.dataDir, chat);
    // No "already up to date" refusal here. The only caller is a reader pressing rebuild, which
    // is them saying the archive should be read again — the pass is not something this code
    // decided to spend. Refusing on version numbers turned that button into one that mostly did
    // nothing, and there was no way to tell it apart from a broken one.
    const kept = memory.entries.filter(function (entry) {
        return entry && (entry.pinned === true || entry.source === 'manual');
    });
    // The bounded form: stop reading at the first floor the kept rows still describe, and leave
    // everything after it alone. Nothing in this app asks for it — rebuild means read the chat
    // again — so the default is the full rewind, which has no stop floor at all.
    const incremental = params.get('incremental') === '1';
    const keepFrom = kept.reduce(function (low, entry) {
        const from = typeof entry.from === 'number' ? entry.from : -1;
        if (from < 0) return low;
        return low < 0 || from < low ? from : low;
    }, -1);
    store.writeMemory(paths.dataDir, chat, Object.assign({}, memory, {
        // The digest is the model's own reading of the same floors. Keeping it would have the new
        // pass continue from the old prompt's summary instead of forming its own.
        digest: '',
        entries: kept,
        events: [],
        scenes: [],
        attributes: [],
        summaries: [],
        arcs: [],
        bridges: [],
        // Undo names rows that are about to stop existing, and the circles are derived from them.
        journal: [],
        communities: null,
        // Anything written by a pass that started before this call belongs to the archive being
        // rewound, and the bump is how that pass finds out.
        epoch: (memory.epoch || 0) + 1,
        updatedAt: 0,
    }));
    try {
        loadChatMemoryState().writeUnits(paths.dataDir, chat, []);
    } catch (e) {
        // A missing units file is already the state the next pass expects.
    }
    const state = store.readState(paths.dataDir, chat);
    const nextState = Object.assign({}, state, {
        lastIndex: -1,
        lastHash: '',
        lastPrefixHash: '',
        integrity: '',
        lastError: '',
        failures: 0,
        hashes: [],
        hot: {},
        skipped: [],
    });
    // An incremental rewind stops reading where the rows it kept begin; a full one has no bound.
    // Without a kept row there is no boundary to stop at, and a stop floor of -2 would make the
    // pass read nothing at all.
    if (incremental && keepFrom >= 0) nextState.rebuildStopAt = keepFrom - 1;
    else delete nextState.rebuildStopAt;
    store.writeState(paths.dataDir, chat, nextState);
    // An archive emptied without a pass behind it is worse than the one it replaced: the reader
    // pressed a button whose whole point was the reading that follows.
    // Keyed by both halves: a rebuild on one character's chat otherwise reported every other
    // character's chat of that name as a rebuild, and the entry was cleared by whichever finished
    // first.
    const rebuildKey = chat.characterId + '/' + chat.chatId;
    rebuildingChats.add(rebuildKey);
    finishRebuild(chat.chatId, chat.characterId)
        .catch(function () {})
        .then(function () { rebuildingChats.delete(rebuildKey); });
    respondJson(res, 202, {
        ok: true,
        started: true,
        kept: kept.length,
        forgotten: Array.isArray(memory.forgotten) ? memory.forgotten.length : 0,
    });
}

/**
 * One consolidation dispatch, shared by the memory page endpoint and the agent's memory_run
 * tool. Returns a plain result object so each caller shapes its own reply.
 */
async function performMemoryRun(chatId, characterId, maxChats, force, maintain) {
    const paths = chatMemoryPaths();
    // The model this pass uses was read when the service started, and the settings page writes its
    // choice to the config file while the service keeps running: without this, picking a different
    // archiving model only took effect after the app was restarted.
    try { config = loadConfig(configPath); } catch (error) { /* keep the one in hand */ }
    // Local-only mode has no model to call: a pass here would read nothing and bill nothing.
    if (!memorySwitches().agent) {
        return {
            ok: false,
            error: 'local_only',
            detail: 'Agent 接管没有开启：当前是纯本地模式，整理不调用模型',
        };
    }
    let engine;
    let model;
    let store;
    try {
        engine = loadChatMemory();
        model = loadChatMemoryModel();
        store = loadChatMemoryStore();
    } catch (e) {
        return { ok: false, error: 'chat_memory_unavailable', detail: e.message };
    }
    const resolved = model.resolveMemoryModel(paths.coreDir);
    if (!resolved) {
        return { ok: false, error: 'no_model', detail: 'tavern model is not configured' };
    }
    // A batch is sized for the model that will read it: a 64k model takes a slice three times the
    // size of what a small local one can, which means fewer batches, less repeated digest per
    // message, and a lower bill for the same chat.
    const sliceChars = model.resolveSliceBudget(paths.coreDir);
    // A named chat is resolved to one record before the pass starts: passing its name down as
    // `only` would let two chats that share that name advance in the same request.
    const scopedChat = chatId
        ? findChatScope(paths.coreDir, chatId, characterId)
        : null;
    if (chatId && !scopedChat) {
        return { ok: false, error: 'chat_not_found' };
    }
    // An incremental rebuild says where to stop; every other dispatch runs unbounded.
    const stateForBound = scopedChat ? store.readState(paths.dataDir, scopedChat) : null;
    const maxFloor = stateForBound && typeof stateForBound.rebuildStopAt === 'number'
        ? stateForBound.rebuildStopAt
        : undefined;
    const report = await engine.runAll({
        coreDir: paths.coreDir,
        dataDir: paths.dataDir,
        maxFloor: maxFloor,
        chats: scopedChat ? [scopedChat] : undefined,
        only: undefined,
        maxChats: typeof maxChats === 'number' ? maxChats : undefined,
        maxInputChars: sliceChars,
        // Only an explicit `force` skips the wait after a failure. Naming a chat does not imply
        // it: the unattended dispatch names the chat it picked, and a pass that treated that as
        // permission would retry a refused batch every couple of minutes, at full price.
        force: force === true,
        // The five-floor batching rule keeps an unattended pass from spending a call on the two
        // messages the reader typed a minute ago. A person who pressed the button has already
        // decided that is worth it, so the batch floor drops to one for them.
        minSlice: force === true ? 1 : undefined,
        // A repair pass costs a call and reads nothing new, so it runs only when a person pressed
        // the button that asked for it, never on the scheduled dispatch.
        maintain: maintain === true,
        complete: function (messages, options) {
            // The pass decides the output budget when a reply comes back truncated; without passing
            // it through, the retry asked the provider for the same amount of room again.
            return model.completeWith(resolved, messages, options);
        },
    });
    recordEvent('memory_run', {
        scanned: report.scanned,
        processed: report.processed,
        skipped: report.skipped,
        failed: report.failed,
    });
    return { ok: true, report: report };
}

const MEMORY_RUN_STATUS = {
    local_only: 409,
    chat_memory_unavailable: 503,
    no_model: 400,
    chat_not_found: 404,
};

// A rebuild dispatch is continuous work with no request waiting on it, so the cap is only there
// to bound a runaway: forty rounds of three batches covers a chat of several thousand floors.
const REBUILD_ROUNDS = 40;

async function handleMemoryRun(req, res) {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch (e) { body = {}; }
    let result;
    // A new request is the reader saying "go on". The stop they pressed belongs to the pass that
    // ended, and leaving the flag in place makes this dispatch return "stopped" at once — the
    // button then answers with a toast and nothing else.
    if ((body.force === true || body.maintain === true) && typeof body.chatId === 'string' && body.chatId) {
        const paths = chatMemoryPaths();
        const chat = findChatScope(paths.coreDir, body.chatId, body.characterId);
        if (chat) {
            const store = loadChatMemoryStore();
            // A stop that the pass has not read yet belongs to a pass that is still running.
            // Clearing it here answered the press with a second dispatch that found nothing to do,
            // while the first one kept writing — the stop looked ignored and the button looked
            // dead. The lease is the witness, and it is released when the pass actually ends.
            // The lease is the witness, and its freshness is measured against the heartbeat the
            // pass writes while a model call is out (one every TTL/3). A plain TTL check is too
            // generous: a stopped or killed pass leaves a lease behind for the rest of it, and that
            // refused the resume button the stop was supposed to enable.
            let alive = false;
            try {
                const lease = store.readLease(paths.dataDir, chat.key);
                const beat = Math.floor(store.LEASE_TTL_MS / 3) + 15000;
                alive = Boolean(lease && lease.owner && Date.now() - (lease.at || 0) < beat);
            } catch (e) { alive = false; }
            if (alive) {
                respondJson(res, 409, { ok: false, error: 'busy' });
                return;
            }
            try { store.takeCancel(paths.dataDir, chat); } catch (e) { /* none */ }
            try {
                const state = store.readState(paths.dataDir, chat);
                if (state.stoppedAt) {
                    store.writeState(paths.dataDir, chat,
                        Object.assign({}, state, { stoppedAt: 0 }));
                }
            } catch (e) { /* the dispatch below still runs */ }
        }
    }
    try {
        result = await performMemoryRun(
            typeof body.chatId === 'string' ? body.chatId : '',
            typeof body.characterId === 'string' ? body.characterId : null,
            typeof body.maxChats === 'number' ? body.maxChats : undefined,
            body.force === true,
            body.maintain === true,
        );
    } catch (e) {
        respondJson(res, 500, { ok: false, error: 'run_failed', detail: e.message });
        return;
    }
    if (!result.ok) {
        const code = MEMORY_RUN_STATUS[result.error] || 500;
        respondJson(res, code, { ok: false, error: result.error, detail: result.detail });
        return;
    }
    const report = result.report;
    // A pass moves the archive forward, and an index that stops at yesterday answers paraphrase
    // questions about yesterday. Only chats that already have vectors are refreshed: building one
    // from nothing is a long CPU job the reader asks for explicitly.
    //
    // The test is what the dispatch did, not how its last batch ended: a chain that filled cues and
    // then found nothing left reports the final batch as skipped, and keying on that flag skipped
    // the top-up for every repair that actually changed something.
    const didWork = (report.processed || 0) > 0 || (report.cuesFilled || 0) > 0;
    if (didWork) {
        report.results.forEach(function (row) {
            if (row && row.ok) freshenIndex(row.chatId, row.characterId);
        });
    }
    respondJson(res, 200, {
        ok: true,
        scanned: report.scanned,
        processed: report.processed,
        skipped: report.skipped,
        failed: report.failed,
        // One dispatch is capped at a few batches so the request stays bounded; this is how
        // the caller knows the chat is not done and another dispatch is worth asking for.
        remaining: report.remaining || 0,
        // Cue repairs are not batches: a dispatch can read no new message and still have done
        // something the reader asked for, and the page says which.
        cuesFilled: report.cuesFilled || 0,
        // Floors this dispatch stepped over because no model would read them. The page says how
        // many, because a pass that reports "done" while part of the chat was never read is the
        // silent-loss shape this whole guard exists to avoid.
        declinedFloors: report.declinedFloors || 0,
        results: report.results.map(function (row) {
            return {
                chatId: row.chatId,
                characterId: row.characterId,
                passes: row.passes,
                cuesFilled: row.cuesFilled || 0,
                remaining: row.remaining || 0,
                ok: row.result.ok,
                skipped: Boolean(row.result.skipped),
                reason: row.result.reason || '',
                error: row.result.error || '',
            };
        }),
    });
    // No warm here. Building the index runs for tens of minutes on a long chat, and starting it
    // from a background pass means the device heats up for a reason the reader was never told.
    // The page offers it instead, with the size of the job in front of it.
}

/**
 * Drops the last turn (the trailing assistant reply and its user message) from a session's
 * history. The chat page calls this before an edit-and-resend or a retry, so the model never
 * reads the same question twice or answers a turn that was rewritten away.
 */
async function handleTruncateLastTurn(req, res) {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch (e) {}
    const sid = typeof body.sessionId === 'string' ? body.sessionId : '';
    const session = sid ? sessions.get(sid) : currentSession();
    if (!session) { respondJson(res, 404, { ok: false, error: 'session_not_found' }); return; }
    let removed = 0;
    while (session.messages.length && session.messages[session.messages.length - 1].role !== 'user') {
        session.messages.pop();
        removed += 1;
    }
    if (session.messages.length && session.messages[session.messages.length - 1].role === 'user') {
        session.messages.pop();
        removed += 1;
    }
    saveSession(session);
    audit('session_truncated', { sessionId: session.id, removed: removed });
    respondJson(res, 200, { ok: true, removed: removed, remaining: session.messages.length });
}

async function handleNewSession(req, res) {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch (e) {}
    const s = createSession(typeof body.title === 'string' ? body.title : '');
    // Without this the framework still holds the previous session's turns, so a brand-new
    // chat would silently continue the deleted one — the very history the reader just cleared.
    applySessionToAgent(s);
    respondJson(res, 200, { ok: true, session: { id: s.id, title: s.title } });
}

async function handleRenameSession(req, res) {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch (e) {}
    const sid = typeof body.sessionId === 'string' ? body.sessionId : '';
    const title = typeof body.title === 'string' ? body.title.trim().slice(0, 60) : '';
    const s = sid ? sessions.get(sid) : null;
    if (!s) { respondJson(res, 404, { ok: false, error: 'session_not_found' }); return; }
    s.title = title || s.title;
    saveSession(s);
    respondJson(res, 200, { ok: true, session: { id: s.id, title: s.title } });
}

async function handleSelectSession(req, res) {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch (e) {}
    const sid = typeof body.sessionId === 'string' ? body.sessionId : '';
    if (sid && sessions.has(sid)) {
        currentSessionId = sid;
        applySessionToAgent(sessions.get(sid));
        // The chat page clears and rebuilds its list on switch, so the select
        // response carries the stored messages; otherwise a picked session
        // would open as an empty page.
        // Only what a reader wrote and what the model answered: system carries the tool schema,
        // toolResult carries raw tool output, and both rendered as if they were replies.
        const visible = sessions.get(sid).messages.filter(function (m) {
            return !m.hidden && (m.role === 'user' || m.role === 'assistant');
        });
        // A reply stored before timestamps existed has none; inheriting the previous turn's keeps
        // the row from being empty on old sessions instead of printing a made-up time.
        let lastAt = 0;
        const messages = visible.map(function (m) {
            const role = m.role || 'assistant';
            const at = typeof m.at === 'number' && m.at > 0 ? m.at : lastAt;
            if (at > 0) lastAt = at;
            let text = '';
            let reasoning = '';
            const content = m.content;
            if (typeof content === 'string') {
                text = content;
            } else if (Array.isArray(content)) {
                for (const part of content) {
                    if (!part || typeof part !== 'object') continue;
                    if (part.type === 'thinking') reasoning += part.text || '';
                    else if (typeof part.text === 'string') text += part.text;
                }
            } else if (content && typeof content === 'object') {
                if (typeof content.text === 'string') text = content.text;
                if (typeof content.reasoning === 'string') reasoning = content.reasoning;
            }
            if (!text && !reasoning) return null;
            return { role, text, reasoning, at: at };
        });
        respondJson(res, 200, {
            ok: true,
            sessionId: sid,
            messages: messages.filter(function (m) { return m !== null; }),
        });
    } else {
        respondJson(res, 404, { ok: false, error: 'session_not_found' });
    }
}

async function handleNotesWrite(req, res) {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch (e) {}
    const sid = typeof body.sessionId === 'string' && body.sessionId ? body.sessionId : currentSessionId;
    const s = sid && sessions.has(sid) ? sessions.get(sid) : null;
    if (!s) { respondJson(res, 404, { ok: false, error: 'session_not_found' }); return; }
    s.notes = typeof body.notes === 'string' ? body.notes.slice(0, 16000) : '';
    saveSession(s);
    audit('working_memory_edited_by_user', { sessionId: s.id, length: s.notes.length });
    respondJson(res, 200, { ok: true, sessionId: s.id, notes: s.notes });
}

function handleHealth(res) {
    respondJson(res, 200, {
        ok: true,
        runtimeVersion: RUNTIME_VERSION,
    });
}


function startServer(port, maxAttempts) {
    // listen() reports a port collision asynchronously; without an error
    // handler the 'error' event would crash the whole core process. Retry
    // upward a few times, then give up and report through the rejection.
    return new Promise(function (resolve, reject) {
        function tryListen(current, attempt) {
            const server = http.createServer(function (req, res) {
                const url = String(req.url || '');
                try {
                    // The port is shared with every app on the device; /health stays open for the
                    // app's port probe, everything that reads or spends memory needs the token.
                    if (!(req.method === 'GET' && url === '/health') && !authorized(req)) {
                        respondJson(res, 401, { ok: false, error: 'unauthorized' });
                        return;
                    }
                    if (req.method === 'GET' && url === '/health') {
                        handleHealth(res);
                    } else if (req.method === 'GET' && url === '/v1/memory/state') {
                        handleMemoryState(res);
                    } else if (req.method === 'GET' && url === '/v1/memory/recall') {
                        handleRecallStatus(res);
                    } else if (req.method === 'GET' && url.indexOf('/v1/memory/sources') === 0) {
                        handleMemorySources(req, res);
                    } else if (req.method === 'GET' && url.indexOf('/v1/memory/entries') === 0) {
                        handleMemoryEntries(req, res);
                    } else if (req.method === 'DELETE' && url.indexOf('/v1/memory/entries') === 0) {
                        handleMemoryDeleteEntry(req, res);
                    } else if (req.method === 'POST' && url === '/v1/memory/orphans/clean') {
                        handleMemoryOrphanClean(req, res);
                    } else if (req.method === 'GET' && url.indexOf('/v1/memory/probe') === 0) {
                        handleMemoryProbe(req, res);
                    } else if (req.method === 'GET' && url.indexOf('/v1/memory/search') === 0) {
                        handleMemorySearch(req, res);
                        handleMemoryCommunitiesRebuild(req, res).catch(function (e) {
                            respondJson(res, 500, { ok: false, error: 'internal', detail: e.message });
                        });
                    } else if (req.method === 'POST' && url === '/v1/memory/settle') {
                        handleMemorySettle(req, res).catch(function (e) {
                            respondJson(res, 500, { ok: false, error: 'internal', detail: e.message });
                        });
                    } else if (req.method === 'POST' && url === '/v1/memory/pin') {
                        handleMemoryPin(req, res).catch(function (e) {
                            respondJson(res, 500, { ok: false, error: 'internal', detail: e.message });
                        });
                    } else if (req.method === 'POST' && url === '/v1/memory/warm') {
                        handleMemoryWarm(req, res).catch(function (e) {
                            respondJson(res, 500, { ok: false, error: 'internal', detail: e.message });
                        });
                    } else if (req.method === 'GET' && url.indexOf('/v1/memory/warm') === 0) {
                        handleMemoryWarmStatus(req, res);
                    } else if (req.method === 'POST' && url === '/v1/memory/entry') {
                        handleMemoryAddEntry(req, res).catch(function (e) {
                            respondJson(res, 500, { ok: false, error: 'internal', detail: e.message });
                        });
                    } else if (req.method === 'POST' && url === '/v1/memory/forget') {
                        handleMemoryForget(req, res).catch(function (e) {
                            respondJson(res, 500, { ok: false, error: 'internal', detail: e.message });
                        });
                    } else if (req.method === 'POST' && url === '/v1/memory/undo') {
                        handleMemoryUndo(req, res).catch(function (e) {
                            respondJson(res, 500, { ok: false, error: 'internal', detail: e.message });
                        });
                    } else if (req.method === 'DELETE' && url.indexOf('/v1/memory/chat') === 0) {
                        handleMemoryClearChat(req, res);
                    } else if (req.method === 'POST' && url.indexOf('/v1/memory/rebuild') === 0) {
                        handleMemoryRebuild(req, res).catch(function (e) {
                            respondJson(res, 500, { ok: false, error: 'internal', detail: e.message });
                        });
                    } else if (req.method === 'GET' && url.indexOf('/v1/memory/tasks') === 0) {
                        handleMemoryTasks(res);
                    } else if (req.method === 'POST' && url === '/v1/memory/disabled') {
                        handleMemoryDisabled(req, res).catch(function (e) {
                            respondJson(res, 500, { ok: false, error: 'internal', detail: e.message });
                        });
                    } else if (req.method === 'POST' && url === '/v1/memory/run') {
                        handleMemoryRun(req, res).catch(function (e) {
                            respondJson(res, 500, { ok: false, error: 'internal', detail: e.message });
                        });
                    } else if (req.method === 'GET' && url === '/v1/sessions') {
                        const list = Array.from(sessions.values()).sort(function (a, b) {
                            return (b.updatedAt || 0) - (a.updatedAt || 0);
                        }).map(function (s) {
                            return { id: s.id, title: s.title, updatedAt: s.updatedAt, messageCount: s.messages.length };
                        });
                        respondJson(res, 200, { sessions: list, current: currentSessionId });
                    } else if (req.method === 'GET' && url.indexOf('/v1/sessions/notes') === 0) {
                        // The chat page shows the scratchpad so the user can see what the
                        // agent currently remembers in this session.
                        const q = url.indexOf('?');
                        const sid = q >= 0 ? new URLSearchParams(url.slice(q + 1)).get('sessionId') : null;
                        const s = sid && sessions.has(sid) ? sessions.get(sid) : currentSession();
                        respondJson(res, 200, {
                            ok: true,
                            sessionId: s.id,
                            notes: typeof s.notes === 'string' ? s.notes : '',
                        });
                    } else if (req.method === 'POST' && url === '/v1/sessions/notes') {
                        handleNotesWrite(req, res).catch(function (e) {
                            respondJson(res, 500, { ok: false, error: 'internal', detail: e.message });
                        });
                    } else if (req.method === 'POST' && url === '/v1/sessions/new') {
                        handleNewSession(req, res).catch(function (e) {
                            respondJson(res, 500, { ok: false, error: 'internal', detail: e.message });
                        });
                    } else if (req.method === 'POST' && url === '/v1/sessions/rename') {
                        handleRenameSession(req, res).catch(function (e) {
                            respondJson(res, 500, { ok: false, error: 'internal', detail: e.message });
                        });
                    } else if (req.method === 'POST' && url === '/v1/sessions/select') {
                        handleSelectSession(req, res).catch(function (e) {
                            respondJson(res, 500, { ok: false, error: 'internal', detail: e.message });
                        });
                    } else if (req.method === 'POST' && url.indexOf('/v1/sessions/delete') === 0) {
                        const q = url.indexOf('?');
                        const sid = q >= 0 ? new URLSearchParams(url.slice(q + 1)).get('id') : '';
                        if (sid) {
                            deleteSession(sid);
                            respondJson(res, 200, { ok: true });
                        } else {
                            respondJson(res, 400, { ok: false, error: 'id_required' });
                        }
                    } else if (req.method === 'POST' && url === '/v1/sessions/truncate-last-turn') {
                        handleTruncateLastTurn(req, res).catch(function (e) {
                            respondJson(res, 500, { ok: false, error: 'internal', detail: e.message });
                        });
                    } else {
                        respondJson(res, 404, { ok: false, error: 'not_found' });
                    }
                } catch (e) {
                    respondJson(res, 500, { ok: false, error: 'internal', detail: e.message });
                }
            });
            function onError(err) {
                if (err && err.code === 'EADDRINUSE' && attempt < maxAttempts) {
                    console.warn('[agent] port ' + current + ' in use, retrying ' + (current + 1));
                    try { server.close(); } catch (e) { /* not yet bound */ }
                    tryListen(current + 1, attempt + 1);
                    return;
                }
                reject(err);
            }
            server.on('error', onError);
            server.listen(current, '127.0.0.1', function () {
                server.removeListener('error', onError);
                resolve({ server: server, port: current });
            });
        }
        tryListen(port, 0);
    });
}

/**
 * Carry agent state out of the core directory. An update replaces that directory
 * wholesale, so the config, the audit trail, the auth allow list and the sessions
 * live beside it instead; a first boot after the move renames the old files over.
 */
function migrateLegacyAgentFiles(legacyRoot, dataDir) {
    var moves = [
        [path.join(legacyRoot, 'agent-config.json'), path.join(dataDir, 'config.json')],
        [path.join(legacyRoot, 'agent-audit.jsonl'), path.join(dataDir, 'audit.jsonl')],
        [path.join(legacyRoot, 'agent-auth.json'), path.join(dataDir, 'auth.json')],
    ];
    try { fs.mkdirSync(dataDir, { recursive: true }); } catch (e) { return; }
    for (var i = 0; i < moves.length; i++) {
        var from = moves[i][0];
        var to = moves[i][1];
        try {
            if (!fs.existsSync(from) || fs.existsSync(to)) continue;
            fs.renameSync(from, to);
        } catch (e) { /* keep booting; the file is only read if present */ }
    }
    var legacySessions = path.join(legacyRoot, 'agent-sessions');
    var sessionsTarget = path.join(dataDir, 'sessions');
    try {
        if (!fs.existsSync(legacySessions)) return;
        fs.mkdirSync(sessionsTarget, { recursive: true });
        var names = fs.readdirSync(legacySessions);
        for (var j = 0; j < names.length; j++) {
            var src = path.join(legacySessions, names[j]);
            var dst = path.join(sessionsTarget, names[j]);
            if (!fs.existsSync(dst)) fs.renameSync(src, dst);
        }
    } catch (e) { /* partial migration is better than none */ }
}

/**
 * Mount the agent inside the core process. Idempotent; failures are reported
 * through the return value and must never propagate to the caller's boot path.
 */
async function startService(options) {
    if (started) {
        return { ok: true, alreadyRunning: true };
    }
    options = options || {};
    coreRoot = options.root || process.cwd();
    const dataDir = options.dataDir || path.join(coreRoot, 'agent-data');
    dataDirVar = dataDir;
    memoryToken = loadOrCreateToken(path.join(dataDir, TOKEN_FILE));
    migrateLegacyAgentFiles(coreRoot, dataDir);
    const configPath = options.configPath || path.join(dataDir, 'config.json');
    configPathVar = configPath;
    const port = options.port || (process.env.AGENT_PORT ? parseInt(process.env.AGENT_PORT, 10) : DEFAULT_PORT);
    config = loadConfig(configPath);
    auditPath = options.auditPath || path.join(dataDir, 'audit.jsonl');
    sessionsDir = path.join(dataDir, 'sessions');
    authAllow = loadAuthAllow(path.join(dataDir, 'auth.json'));
    loadSessions();
    console.log('[memory] service ' + RUNTIME_VERSION + ' starting, sessions=' + sessions.size);
    try {
        const bound = await startServer(port, 5);
        server = bound.server;
        console.log('[memory] HTTP listening on 127.0.0.1:' + bound.port);
    } catch (e) {
        console.error('[memory] HTTP listen failed on port ' + port + ':', e.message);
        throw e;
    }
    started = true;
    return { ok: true, port: server.address().port };
}

function stopService() {
    if (server) {
        try { server.close(); } catch (e) { /* best effort */ }
        server = null;
    }
    started = false;
}

module.exports = {
    RUNTIME_VERSION: RUNTIME_VERSION,
    startService: startService,
    stopService: stopService,
};

if (STANDALONE) {
    startService().catch(function (e) {
        console.error('[agent] fatal boot error:', e);
        process.exit(1);
    });
}
