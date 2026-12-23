'use strict';
// Reads the tavern's chat files. Read-only by design: the tavern keeps the whole chat in memory and
// rewrites the JSONL as a whole, so a memory pass must never write to it.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const store = require('./store.cjs');

const TAIL_SKIP = 2;
// A model call for a handful of messages is not worth it: memory is a summary, not a log.
// Five is the smallest batch the reader found acceptable to pay for.
const MIN_SLICE = 5;

/** Hash of the first `index + 1` messages, so an edit anywhere before the watermark is noticed. */
function prefixHashAt(chat, index) {
    if (index < 0) return '';
    return crypto.createHash('sha1')
        .update(chat.hashes.slice(0, index + 1).join(','))
        .digest('hex')
        .slice(0, 16);
}

function hashText(text) {
    return crypto.createHash('sha1').update(text || '').digest('hex').slice(0, 16);
}

/**
 * A chat file is one metadata line followed by one JSON object per message. Nothing about that is
 * promised by the format, so every field is treated as optional.
 */
function parseChatFile(file) {
    const raw = fs.readFileSync(file, 'utf8');
    const lines = raw.split('\n').filter(function (line) { return line.trim().length > 0; });
    if (lines.length === 0) return { messages: [], integrity: '', header: null };
    let header = null;
    let start = 0;
    try {
        const first = JSON.parse(lines[0]);
        if (first && typeof first === 'object' && !('mes' in first)) {
            header = first;
            start = 1;
        }
    } catch (e) {
        // A malformed first line is still a line; treat the file as messages only.
    }
    const messages = [];
    for (let i = start; i < lines.length; i += 1) {
        let parsed = null;
        try {
            parsed = JSON.parse(lines[i]);
        } catch (e) {
            continue;
        }
        if (!parsed || typeof parsed !== 'object') continue;
        if (parsed.is_system) continue;
        messages.push({
            role: parsed.is_user ? 'user' : 'assistant',
            text: typeof parsed.mes === 'string' ? parsed.mes : '',
            name: typeof parsed.name === 'string' ? parsed.name : '',
        });
    }
    const integrity = header && header.chat_metadata && typeof header.chat_metadata.integrity === 'string'
        ? header.chat_metadata.integrity
        : '';
    return { messages: messages, integrity: integrity, header: header };
}

function chatDirs(coreDir, userHandle) {
    const root = path.join(coreDir, 'data', userHandle || 'default-user', 'chats');
    let entries = [];
    try {
        entries = fs.readdirSync(root, { withFileTypes: true });
    } catch (e) {
        return [];
    }
    return entries
        .filter(function (entry) { return entry.isDirectory(); })
        .map(function (entry) { return path.join(root, entry.name); });
}

function chatFilesIn(directory) {
    try {
        return fs.readdirSync(directory)
            .filter(function (name) { return name.toLowerCase().endsWith('.jsonl'); })
            .sort()
            .map(function (name) { return path.join(directory, name); });
    } catch (e) {
        return [];
    }
}

/**
 * The names a chat folder can have and still belong to something the tavern can open.
 *
 * A chat lives under `chats/<owner>/`, where the owner is the character card's file name or a
 * group's name. Deleting the card leaves those folders on disk, so a list built from the folders
 * alone keeps showing chats nobody can open — they are readable, they are just not chattable any
 * more.
 *
 * Null when neither the characters nor the groups can be read: that is not "nothing is alive", it
 * is "this archive was not laid out the way this build expects", and hiding every chat on that
 * answer is worse than showing a few dead ones.
 */
function liveOwners(coreDir, userHandle) {
    const base = path.join(coreDir, 'data', userHandle || 'default-user');
    const owners = new Set();
    let read = 0;
    try {
        fs.readdirSync(path.join(base, 'characters')).forEach(function (name) {
            const dot = name.lastIndexOf('.');
            const stem = dot > 0 ? name.slice(0, dot) : name;
            if (stem) owners.add(stem);
            read += 1;
        });
    } catch (e) { /* no characters directory */ }
    try {
        const groups = JSON.parse(fs.readFileSync(path.join(base, 'groups.json'), 'utf8'));
        const rows = Array.isArray(groups) ? groups : (groups && Array.isArray(groups.groups) ? groups.groups : []);
        rows.forEach(function (group) {
            if (!group) return;
            if (typeof group.id === 'string' && group.id) { owners.add(group.id); read += 1; }
            if (typeof group.name === 'string' && group.name) owners.add(group.name);
        });
    } catch (e) { /* no groups file */ }
    return read ? owners : null;
}

/** Builds the in-memory description of one chat, including a hash per message for the watermark. */
// describeChat parses the whole chat and hashes every message. The console asks for the state of
// every chat on a timer, so without a cache a chat of a thousand turns was re-read and re-hashed
// several times a second, on the same thread that serves generation. A chat file is rewritten
// whole by the tavern, so mtime plus size identifies its content.
const chatCache = new Map(); // file -> { mtimeMs, size, characterId, chat }
const CHAT_CACHE_LIMIT = 64;

function describeChat(coreDir, characterId, file) {
    const fileName = path.basename(file);
    let stat = null;
    try { stat = fs.statSync(file); } catch (e) { /* deleted between listing and reading */ }
    if (stat) {
        const cached = chatCache.get(file);
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size
            && cached.characterId === characterId) {
            return cached.chat;
        }
    }
    const parsed = parseChatFile(file);
    const hashes = parsed.messages.map(function (message) {
        return hashText(message.role + '\u0000' + message.text);
    });
    const chat = {
        characterId: characterId,
        fileName: fileName,
        chatId: fileName.replace(/\.jsonl$/i, ''),
        key: store.chatKey(characterId, fileName),
        file: file,
        messages: parsed.messages,
        hashes: hashes,
        integrity: parsed.integrity,
        messageCount: parsed.messages.length,
        mtimeMs: stat ? stat.mtimeMs : 0,
    };
    if (stat) {
        if (chatCache.size >= CHAT_CACHE_LIMIT) chatCache.clear();
        chatCache.set(file, {
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            characterId: characterId,
            chat: chat,
        });
    }
    return chat;
}

function listChats(coreDir, userHandle) {
    const chats = [];
    chatDirs(coreDir, userHandle).forEach(function (directory) {
        const characterId = path.basename(directory);
        chatFilesIn(directory).forEach(function (file) {
            try {
                chats.push(describeChat(coreDir, characterId, file));
            } catch (e) {
                // An unreadable chat must not stop the scan; it simply has no memory attached.
            }
        });
    });
    return chats;
}

/**
 * The first floor whose text differs from what the archive already saw. Everything before it is
 * still valid, so a pass can resume there instead of rebuilding the chat from the start.
 *
 * No stored fingerprints means the archive predates them: the caller then has nothing to compare
 * and the pass falls back to a full rebuild.
 */
function divergence(chat, state) {
    const stored = Array.isArray(state && state.hashes) ? state.hashes : [];
    if (!stored.length) return 0;
    const limit = Math.min(stored.length, chat.hashes.length);
    for (let index = 0; index < limit; index += 1) {
        if (stored[index] !== chat.hashes[index]) return index;
    }
    // Every stored floor still matches, so the archive and the file agree as far as both go. The
    // divergence is then wherever the file stops being able to answer: `stored.length` when the
    // chat was appended to, and the end of the file when it was shortened — the floors the archive
    // still describes after that point are messages that no longer exist.
    return Math.min(stored.length, chat.hashes.length);
}

/**
 * The next slice to summarise, or null when there is nothing new.
 *
 * Two rules come from how readers actually use the tavern: the last exchange is never summarised
 * (the model may still be writing it), and a watermark that no longer matches the file means the
 * chat was edited or a message was swiped away, so the slice restarts from the divergence.
 */
function pendingRange(chat, state, options) {
    const tailSkip = options && typeof options.tailSkip === 'number' ? options.tailSkip : TAIL_SKIP;
    const minSlice = options && typeof options.minSlice === 'number' ? options.minSlice : MIN_SLICE;
    // A rebuild that only has to re-read the stale head of a chat stops at the floor where the
    // rows it keeps begin. Without the bound the pass would read past them and write the same rows
    // again, which is the whole cost this is trying to avoid.
    const maxFloor = options && typeof options.maxFloor === 'number' ? options.maxFloor : null;
    let lastProcessable = chat.messageCount - tailSkip - 1;
    if (maxFloor !== null) lastProcessable = Math.min(lastProcessable, maxFloor);
    if (lastProcessable < 0) return null;
    const known = typeof state.lastIndex === 'number' ? state.lastIndex : -1;
    // Comparing only the message at the watermark missed edits earlier in the chat: the text at
    // that index is unchanged, only the ones before it. The prefix hash covers all of them.
    const matches = known >= 0
        && state.lastHash === chat.hashes[known]
        && (!state.lastPrefixHash || state.lastPrefixHash === prefixHashAt(chat, known))
        && (!state.integrity || !chat.integrity || state.integrity === chat.integrity);
    if (matches && known >= lastProcessable) return null;
    const rewindTo = matches ? 0 : divergence(chat, state);
    const from = matches ? known + 1 : rewindTo;
    const count = lastProcessable - from + 1;
    if (count < 1) return null;
    // The minimum is a batching rule: a few new floors can wait for more, and a chat nobody has
    // organised yet is not worth a call while it is still short — the reader may still be typing.
    // A rebuild of an existing archive is neither: the file changed under it, and waiting leaves
    // the old text in the prompt. One edited floor near the end is exactly the case this must not
    // skip, so a rebuild runs at any length.
    if (count < minSlice && (matches || known < 0)) return null;
    return {
        from: from,
        to: lastProcessable,
        count: count,
        restarted: !matches,
        // Where the archive has to be truncated before the pass writes again. Zero means nothing
        // survives and the chat is rebuilt from the first message.
        rewindTo: !matches ? rewindTo : null,
    };
}

/**
 * Keeps a slice inside the input budget by moving its end earlier. Without this the first pass over
 * a long chat summarised the beginning of the transcript and still advanced the watermark past
 * every message it never saw, so the rest was silently lost.
 */
function fitSlice(chat, slice, budget) {
    if (!slice) return null;
    if (!budget || budget <= 0) return slice;
    let used = 0;
    let to = slice.from - 1;
    for (let index = slice.from; index <= slice.to; index += 1) {
        const message = chat.messages[index];
        const cost = (message && message.text ? message.text.length : 0) + 24;
        if (index > slice.from && used + cost > budget) break;
        used += cost;
        to = index;
    }
    if (to < slice.from) return null;
    return Object.assign({}, slice, {
        to: to,
        count: to - slice.from + 1,
        clipped: to < slice.to,
    });
}

/** Watermark that a finished slice leaves behind. */
function nextState(chat, state, to) {
    return Object.assign({}, state, {
        lastIndex: to,
        lastHash: chat.hashes[to] || '',
        lastPrefixHash: prefixHashAt(chat, to),
        // One fingerprint per consolidated floor. An edit anywhere before the watermark is then
        // located to the floor it happened on, which is what keeps a rebuild proportional to the
        // edit instead of to the length of the chat.
        hashes: chat.hashes.slice(0, to + 1),
        integrity: chat.integrity,
        lastError: '',
        failures: 0,
    });
}

module.exports = {
    TAIL_SKIP: TAIL_SKIP,
    MIN_SLICE: MIN_SLICE,
    parseChatFile: parseChatFile,
    describeChat: describeChat,
    listChats: listChats,
    liveOwners: liveOwners,
    pendingRange: pendingRange,
    fitSlice: fitSlice,
    nextState: nextState,
    divergence: divergence,
    hashText: hashText,
    prefixHashAt: prefixHashAt,
};
