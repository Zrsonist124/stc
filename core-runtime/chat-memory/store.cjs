'use strict';
// Sidecar store for per-chat memory. Everything here is a plain file operation on purpose: the
// tavern owns the chat JSONL and rewrites it as a whole, so memory never edits it, and the store
// must stay readable/repairable by hand when something goes wrong.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SCHEMA = 1;
const LEASE_TTL_MS = 5 * 60 * 1000;
// How long a stop stays in force. Long enough for the batch in flight to finish, short enough
// that it cannot be mistaken for the next dispatch refusing to run.
const CANCEL_TTL_MS = 3 * 60 * 1000;

function ensureDir(directory) {
    fs.mkdirSync(directory, { recursive: true });
    return directory;
}

/** Chat ids are file names, which can contain spaces, quotes and slashes' worth of punctuation. */
function chatKey(characterId, fileName) {
    return crypto.createHash('sha1').update(characterId + '/' + fileName).digest('hex').slice(0, 16);
}

function memoryPath(dataDir, key) {
    return path.join(dataDir, 'memory', key + '.memory.json');
}

function statePath(dataDir, key) {
    return path.join(dataDir, 'state', key + '.state.json');
}

// The state units live beside the state file. Kept here, with the rest of the paths, so the list
// of files a chat owns has one definition: a second copy misses one, and a units file left behind
// puts the old cast into a rebuilt chat of the same name.
function unitsPath(dataDir, key) {
    return path.join(dataDir, 'state', key + '.units.json');
}

/** Every file one chat owns. Order is stable because rename pairs the two sides by index. */
function sidecarFiles(dataDir, key) {
    return [
        memoryPath(dataDir, key),
        statePath(dataDir, key),
        progressPath(dataDir, key),
        hitsPath(dataDir, key),
        unitsPath(dataDir, key),
    ];
}

function progressPath(dataDir, key) {
    return path.join(dataDir, 'state', key + '.progress.json');
}

function indexPath(dataDir) {
    return path.join(dataDir, 'index.json');
}

function readJson(file, fallback) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        return fallback;
    }
}

/**
 * Write through a temporary file in the same directory: a killed process leaves either the old
 * content or the new one, never half of each.
 */
function writeJsonAtomic(file, value) {
    ensureDir(path.dirname(file));
    // A shared temporary name lets two writers to the same path truncate each other's content
    // and rename half a file into place. The suffix keeps the temp private to this write.
    const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
    // Replacing a file another process holds open is refused on Windows with EPERM; the writers
    // here are the scheduler and a pressed pass, and the second one only has to wait out the
    // first's rename. On the device (Linux) the rename is atomic and never takes this path.
    const pairable = { EPERM: true, EACCES: true, EBUSY: true };
    for (let attempt = 0; ; attempt += 1) {
        try {
            fs.renameSync(tmp, file);
            return;
        } catch (error) {
            if (attempt < 5 && pairable[error.code]) {
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
                continue;
            }
            try { fs.unlinkSync(tmp); } catch (cleanupError) { /* already gone */ }
            throw error;
        }
    }
}

function emptyMemory(chat) {
    return {
        schema: SCHEMA,
        chatId: chat.chatId,
        key: chat.key,
        characterId: chat.characterId,
        fileName: chat.fileName,
        updatedAt: 0,
        // Bumped when the chat is cleared. A pass that started before the clear holds work for an
        // archive that no longer exists; comparing this against the file it is about to write is
        // how it knows to drop that work instead of writing it back.
        epoch: 0,
        digest: '',
        entries: [],
        events: [],
        scenes: [],
        attributes: [],
        summaries: [],
        arcs: [],
        // Reader edits: an inverse-operation log for undo, and the topics they asked to forget.
        // Both live in the memory file so they travel with the memory and survive a reinstall.
        journal: [],
        forgotten: [],
    };
}

/**
 * Reinforcements live in their own tiny file. Folding a counter into the memory sidecar means
 * writing a few hundred kilobytes of JSON and an fsync-class rename for one integer, once per
 * generation. Keeping the counters apart makes that write proportional to what was used rather
 * than to how much has been remembered; the next real write of the sidecar folds them back in.
 */
function hitsPath(dataDir, key) {
    return path.join(dataDir, 'state', key + '.hits.json');
}

function readHits(dataDir, key) {
    const stored = readJson(hitsPath(dataDir, key), null);
    return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : null;
}

function readMemory(dataDir, chat) {
    const stored = readJson(memoryPath(dataDir, chat.key), null);
    const memory = stored
        ? Object.assign(emptyMemory(chat), stored, {
            chatId: chat.chatId,
            key: chat.key,
            characterId: chat.characterId,
            fileName: chat.fileName,
            entries: Array.isArray(stored.entries) ? stored.entries : [],
        })
        : emptyMemory(chat);
    const pending = readHits(dataDir, chat.key);
    if (pending) {
        for (const entry of memory.entries) {
            const row = entry && pending[entry.id];
            if (!row || typeof row !== 'object') continue;
            // Absolute values, not deltas: the counter file always holds the running total, so
            // folding it in twice — a read after a write, a caller that already merged it — lands
            // on the same number instead of inflating it.
            entry.hits = Math.max(entry.hits || 0, typeof row.hits === 'number' ? row.hits : 0);
            if (typeof row.lastHit === 'number') entry.lastHit = row.lastHit;
        }
    }
    return memory;
}

/**
 * Reinforces the rows one prompt actually used: hits rises by one per generation that carried
 * the row, stamped with the floor the prompt answered. Re-reads before writing so a
 * consolidation landing in the same moment loses nothing but this counter.
 */
/**
 * Id set plus the counts already stored in the sidecar, keyed by the sidecar's own mtime.
 * Answering "does this id exist, and what is its count" must not parse the whole memory file on
 * every generation, so the answer is snapshotted here. The sidecar is not rewritten for a
 * counter, which is what keeps the snapshot valid for as long as the file is.
 */
const idCache = new Map();

function knownIds(dataDir, chat) {
    const file = memoryPath(dataDir, chat.key);
    let stat = null;
    try {
        stat = fs.statSync(file);
    } catch (error) {
        return null;
    }
    const cached = idCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;
    const stored = readJson(file, null);
    const current = new Map();
    for (const entry of (stored && Array.isArray(stored.entries) ? stored.entries : [])) {
        if (entry && entry.id) current.set(entry.id, entry.hits || 0);
    }
    const snapshot = { mtimeMs: stat.mtimeMs, size: stat.size, current: current };
    if (idCache.size >= 64) idCache.clear();
    idCache.set(file, snapshot);
    return snapshot;
}

function touchEntries(dataDir, chat, ids, floor) {
    if (!Array.isArray(ids) || ids.length === 0) return 0;
    const snapshot = knownIds(dataDir, chat);
    if (!snapshot) return 0;
    const hit = ids.filter(function (id) { return snapshot.current.has(id); });
    if (!hit.length) return 0;
    const pending = readHits(dataDir, chat.key) || {};
    for (const id of hit) {
        // The snapshot is the sidecar's own count; the counter file holds the running total since
        // the last fold, so the next value is the larger of the two plus one.
        const base = Math.max(snapshot.current.get(id) || 0, pending[id] && pending[id].hits || 0);
        pending[id] = { hits: base + 1, lastHit: floor };
    }
    writeJsonAtomic(hitsPath(dataDir, chat.key), pending);
    return hit.length;
}

function writeMemory(dataDir, chat, memory) {
    const next = Object.assign({}, memory, { schema: SCHEMA, updatedAt: Date.now() });
    // Only the consolidation path computes circles. The cue backfill and the archive rebuild hand
    // over a memory they did not compute, and without this line the assign above would drop the
    // stored field every time one of them ran.
    if (next.communities === undefined) {
        const previous = readJson(memoryPath(dataDir, chat.key), null);
        if (previous && previous.communities) next.communities = previous.communities;
    }
    const pending = readHits(dataDir, chat.key);
    // Fold the counters into the file being written and drop the delta file: both sides hold the
    // running total, so a caller that read first and one that did not end up at the same count.
    if (pending) {
        const byId = new Map();
        for (const entry of (Array.isArray(next.entries) ? next.entries : [])) {
            if (entry && entry.id) byId.set(entry.id, entry);
        }
        for (const id of Object.keys(pending)) {
            const row = pending[id];
            const entry = byId.get(id);
            if (!entry || !row || typeof row !== 'object') continue;
            entry.hits = Math.max(entry.hits || 0, typeof row.hits === 'number' ? row.hits : 0);
            if (typeof row.lastHit === 'number') entry.lastHit = row.lastHit;
        }
        try {
            fs.unlinkSync(hitsPath(dataDir, chat.key));
        } catch (error) {
            // Already gone.
        }
    }
    writeJsonAtomic(memoryPath(dataDir, chat.key), next);
    return next;
}

// Ranges a pass set aside instead of reading, newest last. Twenty is enough to describe the holes
// a reader would notice, while keeping the state file small enough to parse on every dispatch.
const MAX_SKIPPED = 20;

function readState(dataDir, chat) {
    const stored = readJson(statePath(dataDir, chat.key), null) || {};
    return {
        key: chat.key,
        chatId: chat.chatId,
        characterId: chat.characterId,
        lastIndex: typeof stored.lastIndex === 'number' ? stored.lastIndex : -1,
        lastHash: typeof stored.lastHash === 'string' ? stored.lastHash : '',
        lastPrefixHash: typeof stored.lastPrefixHash === 'string' ? stored.lastPrefixHash : '',
        integrity: typeof stored.integrity === 'string' ? stored.integrity : '',
        updatedAt: typeof stored.updatedAt === 'number' ? stored.updatedAt : 0,
        lastError: typeof stored.lastError === 'string' ? stored.lastError : '',
        // Consecutive failures. A chat whose answer keeps coming back unparseable would otherwise
        // be retried on every dispatch, and every retry is a paid model call.
        failures: typeof stored.failures === 'number' ? stored.failures : 0,
        // When the last failure happened: the wait before an unattended retry is measured from
        // it, and an older state file without it is treated as due immediately.
        lastFailureAt: typeof stored.lastFailureAt === 'number' ? stored.lastFailureAt : 0,
        // When the reader last stopped this chat. The task list keeps the row quiet for a while
        // after a stop, and that window is read from here; a whitelist that drops it makes every
        // stop look ignored as soon as the cancel file expires.
        stoppedAt: typeof stored.stoppedAt === 'number' ? stored.stoppedAt : 0,
        // When the running pass itself noticed the stop. The page prints it, so a stop that was
        // asked for and a stop that arrived can be told apart.
        lastStopSeenAt: typeof stored.lastStopSeenAt === 'number' ? stored.lastStopSeenAt : 0,
        // Read from the lease file: state.json no longer carries it, and a lease that only exists
        // in memory is the one thing this has to survive a restart for.
        lease: readLease(dataDir, chat.key),
        // One fingerprint per consolidated floor. Dropping it on the way through would disable
        // partial rewinds without a word, and every edit would pay for a full rebuild again.
        hashes: Array.isArray(stored.hashes) ? stored.hashes : [],
        // Short-term heat for the temporary network: node id to weight, written by the injection
        // path. Unknown fields are dropped here, so this one has to be listed or the map dies
        // between turns.
        hot: stored.hot && typeof stored.hot === 'object' && !Array.isArray(stored.hot)
            ? stored.hot
            : {},
        // The reader switched this chat out of memory: nothing here is read, written, or carried
        // into a prompt. Listed here because this function is a whitelist, and a switch that the
        // next read drops is a switch that turns itself back on.
        disabled: stored.disabled === true,
        // Stretches a pass stepped over: the model would not read them, so the watermark moved
        // past rather than leaving the whole chat stuck before them. A whitelist that drops this
        // would make the gap invisible and the page would say everything was organised.
        skipped: (Array.isArray(stored.skipped) ? stored.skipped : [])
            .filter(function (row) {
                return row && typeof row.from === 'number' && typeof row.to === 'number';
            })
            .map(function (row) {
                return {
                    from: row.from,
                    to: row.to,
                    count: typeof row.count === 'number' ? row.count : (row.to - row.from + 1),
                    at: typeof row.at === 'number' ? row.at : 0,
                    reason: typeof row.reason === 'string' ? row.reason : '',
                };
            })
            .slice(-MAX_SKIPPED),
    };
}

function writeState(dataDir, chat, state) {
    const next = Object.assign({}, state, { key: chat.key, updatedAt: Date.now() });
    writeJsonAtomic(statePath(dataDir, chat.key), next);
    return next;
}

/**
 * What the current pass is doing. One model call plus the slice it was given can take a minute,
 * and a page that only says a pass is running cannot tell a slow one from a dead one. The row is written
 * when a batch starts and removed when the pass ends, so anything left behind is stale and the
 * readers compare `at` against the wall clock.
 */
function writeProgress(dataDir, chat, progress) {
    try {
        writeJsonAtomic(progressPath(dataDir, chat.key), Object.assign({}, progress, {
            chatId: chat.chatId,
            characterId: chat.characterId,
            at: Date.now(),
        }));
    } catch (error) {
        // Progress is a courtesy; a failed write must never cost the pass.
    }
}

/**
 * A request to stop the pass on this chat.
 *
 * A file rather than memory: the pass runs in the same process, but a rebuild spans several
 * dispatches, and the flag has to outlive the request that set it. Read once and removed, so a
 * stop meant for this run cannot cancel the next one.
 */
function cancelPath(dataDir, key) {
    return path.join(dataDir, 'state', key + '.cancel.json');
}

function writeCancel(dataDir, chat) {
    try {
        writeJsonAtomic(cancelPath(dataDir, chat.key), { at: Date.now() });
        return true;
    } catch (error) {
        return false;
    }
}

/** The stop flag without consuming it: a call already in flight asks once per half second. */
function peekCancel(dataDir, chat) {
    try {
        const asked = JSON.parse(fs.readFileSync(cancelPath(dataDir, chat.key), 'utf8'));
        if (!asked || typeof asked.at !== 'number') return true;
        return Date.now() - asked.at < CANCEL_TTL_MS;
    } catch (error) {
        return false;
    }
}

function takeCancel(dataDir, chat) {
    const file = cancelPath(dataDir, chat.key);
    try {
        if (!fs.existsSync(file)) return false;
        const asked = JSON.parse(fs.readFileSync(file, 'utf8'));
        fs.unlinkSync(file);
        if (!asked || typeof asked.at !== 'number') return true;
        // A stop belongs to the run that was going when it was asked for. Without this the flag
        // outlives it and every later pass on that chat returns at once, which reads as the pass
        // refusing to start rather than as a stop from ten minutes ago.
        return Date.now() - asked.at < CANCEL_TTL_MS;
    } catch (error) {
        return false;
    }
}

function readProgress(dataDir, key) {
    const stored = readJson(progressPath(dataDir, key), null);
    return stored && typeof stored === 'object' ? stored : null;
}

function clearProgress(dataDir, key) {
    try {
        fs.unlinkSync(progressPath(dataDir, key));
    } catch (error) {
        // Already gone.
    }
}

function writeIndex(dataDir, rows) {
    writeJsonAtomic(indexPath(dataDir), {
        schema: SCHEMA,
        generatedAt: new Date().toISOString(),
        chats: rows,
    });
}

/**
 * Index rows whose chat file is gone.
 *
 * Deleting a chat in the tavern deletes the transcript and nothing else: the sidecars stay, with
 * every row that chat ever produced. They cost disk, they never appear in the chat list, and a new
 * chat that happens to reuse the name inherits the old memory until the next pass rewrites it —
 * which is exactly the case where a reader would say "it remembers someone else's story".
 *
 * Nothing is deleted here. The caller is given the rows and decides; `cleanOrphans` moves them
 * into a dated folder rather than unlinking, so an archive deleted by mistake can be put back.
 */
function listOrphans(dataDir, liveChatKeys) {
    const live = liveChatKeys instanceof Set ? liveChatKeys : new Set(liveChatKeys || []);
    return readIndex(dataDir).filter(function (row) {
        if (!row || !row.key) return false;
        // A row without a chatId cannot be matched at all; keeping it is the safe answer, since
        // the alternative is moving a live archive's memory out of the way.
        if (!row.chatId) return false;
        // A chat is identified by its character as well as its name: the tavern reuses date-based
        // file names, so a name alone keeps the other character's archive alive.
        return !live.has((row.characterId || '') + '/' + row.chatId);
    }).map(function (row) {
        const files = sidecarFiles(dataDir, row.key);
        let bytes = 0;
        let present = 0;
        for (const file of files) {
            try {
                bytes += fs.statSync(file).size;
                present += 1;
            } catch (error) { /* not written for this chat */ }
        }
        return {
            key: row.key,
            chatId: row.chatId,
            characterId: row.characterId || '',
            files: present,
            bytes: bytes,
        };
    });
}

/**
 * Moves the given rows' sidecars into `<dataDir>/trash/<stamp>/` and drops them from the index.
 *
 * The move is a rename inside the same tree, so it either happens or it does not; and the folder
 * is dated, so "clean up" stays undoable with a file manager rather than being a delete dressed
 * up as housekeeping.
 */
function cleanOrphans(dataDir, orphans, stamp, mode) {
    const rows = Array.isArray(orphans) ? orphans.filter(function (row) { return row && row.key; }) : [];
    if (!rows.length) return { moved: 0, bytes: 0, folder: '' };
    // Two endings for the same decision: moving the files aside keeps a wrong press recoverable,
    // deleting them does not. The caller says which one the reader asked for.
    const purge = mode === 'purge';
    const at = stamp || new Date().toISOString().replace(/[:.]/g, '-');
    const folder = purge ? '' : path.join(dataDir, 'trash', at);
    let moved = 0;
    let bytes = 0;
    for (const row of rows) {
        const files = sidecarFiles(dataDir, row.key);
        for (const file of files) {
            if (!fs.existsSync(file)) continue;
            let size = 0;
            try { size = fs.statSync(file).size; } catch (error) { size = 0; }
            if (purge) {
                fs.unlinkSync(file);
            } else {
                // The original folder is kept (memory/ and state/ side by side), so putting a file
                // back is a drag in a file manager rather than a guess about where it belonged.
                const target = path.join(folder, path.relative(dataDir, file));
                fs.mkdirSync(path.dirname(target), { recursive: true });
                fs.renameSync(file, target);
            }
            moved += 1;
            bytes += size;
        }
    }
    const keys = new Set(rows.map(function (row) { return row.key; }));
    writeIndex(dataDir, readIndex(dataDir).filter(function (row) {
        return row && !keys.has(row.key);
    }));
    return { moved: moved, bytes: bytes, folder: folder };
}

function readIndex(dataDir) {
    const stored = readJson(indexPath(dataDir), null);
    return stored && Array.isArray(stored.chats) ? stored.chats : [];
}

/**
 * One task per chat at a time, held as its own file.
 *
 * Taking it by reading state.json and writing it back is not exclusion: two processes both read
 * "no lease" and both write theirs. Creating a file with O_EXCL is the one operation a filesystem
 * serialises for us, so ownership is decided by whoever manages to create it, not by who wrote
 * last.
 */
function leasePath(dataDir, key) {
    return path.join(dataDir, 'state', key + '.lease.json');
}

function readLease(dataDir, key) {
    const stored = readJson(leasePath(dataDir, key), null);
    if (!stored || typeof stored.owner !== 'string' || typeof stored.at !== 'number') return null;
    return stored;
}

function acquireLease(dataDir, chat, owner, now) {
    const at = typeof now === 'number' ? now : Date.now();
    const file = leasePath(dataDir, chat.key);
    ensureDir(path.dirname(file));
    const claim = function () {
        const handle = fs.openSync(file, 'wx');
        try {
            fs.writeSync(handle, JSON.stringify({ owner: owner, at: at }));
        } finally {
            fs.closeSync(handle);
        }
    };
    try {
        claim();
        return true;
    } catch (error) {
        if (error && error.code !== 'EEXIST') return false;
    }
    const held = readLease(dataDir, chat.key);
    // A lease nobody has renewed for a whole TTL is a crashed run, not a busy one.
    if (held && at - held.at < LEASE_TTL_MS) return false;
    try {
        fs.unlinkSync(file);
    } catch (error) { /* someone else cleared it first */ }
    try {
        claim();
        return true;
    } catch (error) {
        return false;
    }
}

/** Extends the lease a long model call is still using. Returns false when it is no longer ours. */
function renewLease(dataDir, chat, owner, now) {
    const at = typeof now === 'number' ? now : Date.now();
    const held = readLease(dataDir, chat.key);
    if (!held || held.owner !== owner) return false;
    writeJsonAtomic(leasePath(dataDir, chat.key), { owner: owner, at: at });
    return true;
}

function releaseLease(dataDir, chat, owner) {
    const held = readLease(dataDir, chat.key);
    if (held && held.owner !== owner) return readState(dataDir, chat);
    try {
        fs.unlinkSync(leasePath(dataDir, chat.key));
    } catch (error) { /* already gone */ }
    return readState(dataDir, chat);
}

module.exports = {
    touchEntries: touchEntries,
    SCHEMA: SCHEMA,
    MAX_SKIPPED: MAX_SKIPPED,
    LEASE_TTL_MS: LEASE_TTL_MS,
    chatKey: chatKey,
    unitsPath: unitsPath,
    sidecarFiles: sidecarFiles,
    ensureDir: ensureDir,
    memoryPath: memoryPath,
    statePath: statePath,
    progressPath: progressPath,
    cancelPath: cancelPath,
    writeCancel: writeCancel,
    takeCancel: takeCancel,
    peekCancel: peekCancel,
    hitsPath: hitsPath,
    indexPath: indexPath,
    readMemory: readMemory,
    writeMemory: writeMemory,
    readState: readState,
    writeState: writeState,
    writeProgress: writeProgress,
    readProgress: readProgress,
    clearProgress: clearProgress,
    writeIndex: writeIndex,
    readIndex: readIndex,
    listOrphans: listOrphans,
    cleanOrphans: cleanOrphans,
    acquireLease: acquireLease,
    readLease: readLease,
    releaseLease: releaseLease,
    renewLease: renewLease,
    leasePath: leasePath,
};
