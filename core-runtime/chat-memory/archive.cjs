'use strict';
// What happens to a chat's archive when the chat itself moves or goes away.
//
// Both operations exist for the same reason: a sidecar is named by a hash of the chat's name, so
// the name is the link. A deletion that misses one file leaves something the console never lists
// again, and a rename that misses one splits a single chat across two keys — the new one empty,
// the old one unreachable. Keeping the file list and the index rewrite here, away from express,
// is what lets both be tested against a directory.

const fs = require('node:fs');
const path = require('node:path');
const store = require('./store.cjs');

/** The five files one chat owns, in a stable order so a rename can pair them up. */
function sidecarPaths(dataDir, key) {
    // Defined once, in the module that owns the paths: a second copy is a second list, and the
    // one that misses a file deletes four of five.
    return store.sidecarFiles(dataDir, key);
}

function dataDirOf(dataRoot) {
    return path.join(dataRoot, 'stctrl-chat-memory');
}

/**
 * Drops every file of one chat and its row in the index.
 *
 * The index matters as much as the files: the console lists chats from it, so a row left behind
 * is a chat that still appears there with nothing under it.
 */
function deleteChatFiles(dataRoot, key) {
    const dir = dataDirOf(dataRoot);
    for (const file of sidecarPaths(dir, key)) {
        try { fs.unlinkSync(file); } catch (error) { /* already gone */ }
    }
    // The lease is not data, so it is not in the sidecar list, but a deleted chat must not leave
    // one behind: a stale claim under a reused key would block the next chat's first pass.
    try { fs.unlinkSync(store.leasePath(dir, key)); } catch (error) { /* not held */ }
    const rows = store.readIndex(dir);
    const kept = rows.filter(function (row) { return !row || row.key !== key; });
    if (kept.length !== rows.length) store.writeIndex(dir, kept);
}

/** The name on disk, given the stem the core sanitized to and the name the user typed. */
function withExtension(stem, raw) {
    const fallback = typeof raw === 'string' ? raw : '';
    if (typeof stem !== 'string' || !stem) return fallback;
    return /\.jsonl$/i.test(fallback) ? stem + '.jsonl' : stem;
}

/**
 * Moves a chat's archive from its old name to its new one.
 *
 * Returns 'moved', 'absent' (nothing was stored under the old name), 'conflict' (the new name
 * already has an archive) or 'unknown' (neither name is usable). The caller decides what to say;
 * merging two histories is never one of the answers, because which of the two a reader wants is
 * not something a rename can know.
 */
function adoptRename(dataRoot, names) {
    // The core sanitizes both names before it builds the paths, so the files carry the
    // sanitized spelling while the request body carries the typed one. The key is a hash of the
    // name on disk; hashing the typed one moves the archive where nothing reads it.
    const sanitized = (names && names.sanitized) || {};
    const original = withExtension(sanitized.original, names && names.original);
    const renamed = withExtension(sanitized.renamed, names && names.renamed);
    if (!original || !renamed || original === renamed) return 'unknown';
    const dir = dataDirOf(dataRoot);
    const rows = store.readIndex(dir);
    const avatar = typeof names.avatar === 'string' ? names.avatar : '';
    const avatarStem = avatar
        ? path.basename(avatar).replace(/\.(png|jpe?g|webp)$/i, '')
        : '';
    const chatId = original.replace(/\.jsonl$/i, '');
    const derivedKey = avatarStem ? store.chatKey(avatarStem, original) : '';
    // Index rows carry the key and the chat id, not the file name, so both spellings are tried.
    // The character is filtered first: the tavern reuses date-based chat names, so matching on
    // chatId alone would hand this rename another character's archive.
    const candidates = avatarStem
        ? rows.filter(function (item) { return item && item.characterId === avatarStem; })
        : rows;
    const row = candidates.find(function (item) {
        return item && (item.chatId === chatId || item.fileName === original
            || (derivedKey && item.key === derivedKey));
    }) || null;
    const characterId = avatarStem || (row && row.characterId) || '';
    if (!characterId) return 'unknown';
    const derived = store.chatKey(characterId, original);
    // The row names where the archive should be; the disk says where it is. After an earlier
    // rename that failed to update the row, the two disagree, and the files are the truth.
    let oldKey = (row && row.key) || derived;
    if (!fs.existsSync(store.memoryPath(dir, oldKey)) && fs.existsSync(store.memoryPath(dir, derived))) {
        oldKey = derived;
    }
    const newKey = store.chatKey(characterId, renamed);
    if (oldKey === newKey) return 'unknown';

    const from = sidecarPaths(dir, oldKey);
    const to = sidecarPaths(dir, newKey);
    const present = from.filter(function (file) { return fs.existsSync(file); });
    if (!present.length) return 'absent';
    if (to.some(function (file) { return fs.existsSync(file); })) return 'conflict';

    let moved = 0;
    for (let index = 0; index < from.length; index += 1) {
        if (!fs.existsSync(from[index])) continue;
        try {
            fs.renameSync(from[index], to[index]);
            moved += 1;
        } catch (error) { /* one file failing must not strand the rest */ }
    }
    if (!moved) return 'conflict';

    const chat = {
        key: newKey,
        chatId: renamed.replace(/\.jsonl$/i, ''),
        characterId: characterId,
        fileName: renamed,
    };
    // The archive carries its own name and the reader answers from that copy; left alone it keeps
    // calling itself the old chat.
    const memory = store.readMemory(dir, chat);
    if (Array.isArray(memory.entries) && memory.entries.length) store.writeMemory(dir, chat, memory);
    if (row) {
        Object.assign(row, chat);
        store.writeIndex(dir, rows);
    }
    return 'moved';
}

module.exports = {
    dataDirOf: dataDirOf,
    sidecarPaths: sidecarPaths,
    deleteChatFiles: deleteChatFiles,
    adoptRename: adoptRename,
};
