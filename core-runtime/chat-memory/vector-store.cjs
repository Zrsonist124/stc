'use strict';
// Vectors on disk, so a restart does not throw away the most expensive work this app does.
//
// A chat's vectors cost minutes of device time to compute and are dropped on exit, because the
// cache lives in memory. That made the feature a switch nobody could afford to turn on: every
// launch paid the same first pass again. This module keeps them beside the memory archive.
//
// Format, and why: 512 floats per sentence as JSON is roughly ten times the bytes and has to be
// parsed at startup; a fixed-length binary record can be seeked and read in one pass. Each record
// is a sha1 of the text plus the vector, so a sentence that changes simply stops matching — there
// is no update in place and no index to keep consistent.
//
// The file is append-only. Records for text that has since been edited stay until the file is
// rewritten; that is deliberate, because rewriting on every pass would cost more than the waste.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const semantic = require('./semantic.cjs');

const MAGIC = 'STVEC001';
const DIGEST_BYTES = 20;
const FIXED_HEADER = 14;          // magic + dimensions + tag length
const DIR = 'vectors';
const READ_CHUNK = 256;
// Rewrite once the file holds this many times more records than the cache keeps. Below that the
// dead records are cheaper to leave than to compact.
const REWRITE_RATIO = 2;
const REWRITE_FLOOR = 2048;

// Which files this process has already read, and which digests they hold. Loading twice would
// cost a file scan per generation; the second call is a map lookup.
const loaded = new Map();

function fileFor(dataRoot, fileName, tag) {
    const chat = crypto.createHash('sha1').update(String(fileName)).digest('hex').slice(0, 16);
    const source = crypto.createHash('sha1').update(String(tag || '')).digest('hex').slice(0, 8);
    return path.join(dataRoot, 'stctrl-chat-memory', DIR, chat + '.' + source + '.vec');
}

function headerSizeFor(tagLength) {
    const size = FIXED_HEADER + tagLength;
    return size + ((8 - (size % 8)) % 8);
}

function buildHeader(tag, dimensions) {
    const raw = Buffer.from(String(tag || ''), 'utf8');
    const size = headerSizeFor(raw.length);
    const buffer = Buffer.alloc(size);
    buffer.write(MAGIC, 0, 'utf8');
    buffer.writeUInt16LE(dimensions, 8);
    buffer.writeUInt32LE(raw.length, 10);
    raw.copy(buffer, FIXED_HEADER);
    return buffer;
}

function parseHeader(buffer, size) {
    if (size < FIXED_HEADER) return null;
    if (buffer.toString('utf8', 0, 8) !== MAGIC) return null;
    const dimensions = buffer.readUInt16LE(8);
    const tagLength = buffer.readUInt32LE(10);
    if (!dimensions || dimensions > 8192) return null;
    if (tagLength > 200 || size < FIXED_HEADER + tagLength) return null;
    return {
        dimensions: dimensions,
        tag: buffer.toString('utf8', FIXED_HEADER, FIXED_HEADER + tagLength),
        size: headerSizeFor(tagLength),
    };
}

/**
 * Everything this file already holds, newest last.
 *
 * Read backwards so a cache that fills up keeps the end of the chat: a record's position in the
 * file is the order it was written, and the recent half of a chat is the half a question is most
 * likely to be about.
 */
function load(dataRoot, fileName, options) {
    const settings = options || {};
    const tag = semantic.sourceOf(settings.coreRoot);
    const file = fileFor(dataRoot, fileName, tag);
    const seen = loaded.get(file);
    if (seen) return 0;

    const known = new Set();
    loaded.set(file, known);
    let descriptor = null;
    try {
        const stat = fs.statSync(file);
        if (!stat.size) return 0;
        descriptor = fs.openSync(file, 'r');
        const head = Buffer.alloc(Math.min(1024, stat.size));
        const read = fs.readSync(descriptor, head, 0, head.length, 0);
        const header = parseHeader(head.subarray(0, read), read);
        // A file from another model is not a partial match to be salvaged: its numbers mean
        // something else. The name already separates them, and this guards an edited file name.
        if (!header || header.tag !== tag) return 0;

        const recordSize = DIGEST_BYTES + header.dimensions * 4;
        const body = stat.size - header.size;
        if (body < recordSize) return 0;
        const count = Math.floor(body / recordSize);
        let restored = 0;
        for (let end = count; end > 0; end -= READ_CHUNK) {
            const start = Math.max(0, end - READ_CHUNK);
            const rows = end - start;
            const buffer = Buffer.alloc(rows * recordSize);
            fs.readSync(descriptor, buffer, 0, buffer.length, header.size + start * recordSize);
            for (let at = rows - 1; at >= 0; at -= 1) {
                const base = at * recordSize;
                const digest = buffer.toString('hex', base, base + DIGEST_BYTES);
                known.add(digest);
                const vector = new Float32Array(header.dimensions);
                for (let i = 0; i < header.dimensions; i += 1) {
                    vector[i] = buffer.readFloatLE(base + DIGEST_BYTES + i * 4);
                }
                if (semantic.restore(digest, vector, tag)) restored += 1;
            }
        }
        return restored;
    } catch (error) {
        return 0;
    } finally {
        if (descriptor !== null) {
            try { fs.closeSync(descriptor); } catch (error) { /* the read already succeeded */ }
        }
    }
}

function readCount(file) {
    try {
        const stat = fs.statSync(file);
        if (!stat.size) return { count: 0, dimensions: 0 };
        const descriptor = fs.openSync(file, 'r');
        try {
            const head = Buffer.alloc(Math.min(1024, stat.size));
            const read = fs.readSync(descriptor, head, 0, head.length, 0);
            const header = parseHeader(head.subarray(0, read), read);
            if (!header) return { count: 0, dimensions: 0 };
            const recordSize = DIGEST_BYTES + header.dimensions * 4;
            return {
                count: Math.floor((stat.size - header.size) / recordSize),
                dimensions: header.dimensions,
            };
        } finally {
            fs.closeSync(descriptor);
        }
    } catch (error) {
        return { count: 0, dimensions: 0 };
    }
}

/**
 * Writes the vectors this pass computed and the file does not already hold.
 *
 * `texts` is what the caller fed the model. Nothing here decides what deserves a vector: if the
 * cache has one for a text and the file does not, it is written, because the alternative is paying
 * for it again after the next restart.
 */
function flush(dataRoot, fileName, options) {
    const settings = options || {};
    const texts = Array.isArray(settings.texts) ? settings.texts : [];
    if (!texts.length) return 0;
    const tag = semantic.sourceOf(settings.coreRoot);
    const file = fileFor(dataRoot, fileName, tag);
    let known = loaded.get(file);
    if (!known) {
        load(dataRoot, fileName, settings);
        known = loaded.get(file) || new Set();
        loaded.set(file, known);
    }

    const records = [];
    let dimensions = 0;
    const seen = new Set();
    for (const text of texts) {
        const digest = semantic.digestOf(text);
        if (!digest || known.has(digest) || seen.has(digest)) continue;
        const vector = semantic.vectorFor(digest, tag);
        if (!vector) continue;
        seen.add(digest);
        known.add(digest);
        dimensions = vector.length;
        const record = Buffer.alloc(DIGEST_BYTES + dimensions * 4);
        Buffer.from(digest, 'hex').copy(record, 0);
        for (let i = 0; i < dimensions; i += 1) {
            record.writeFloatLE(vector[i], DIGEST_BYTES + i * 4);
        }
        records.push(record);
    }
    if (!records.length) return 0;

    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const existing = fs.existsSync(file) ? fs.statSync(file).size : 0;
        const parts = [];
        if (!existing) parts.push(buildHeader(tag, dimensions));
        for (const record of records) parts.push(record);
        fs.appendFileSync(file, Buffer.concat(parts));
        return records.length;
    } catch (error) {
        return 0;
    }
}

/**
 * Drops records nothing reads any more.
 *
 * Text that was edited leaves its vector behind: the digest no longer matches anything, so the
 * record is dead weight that still has to be read at startup. Rewriting keeps only the digests the
 * cache still holds, which is the recent part of the chat plus whatever this process computed.
 */
function compact(dataRoot, fileName, options) {
    const settings = options || {};
    const tag = semantic.sourceOf(settings.coreRoot);
    const file = fileFor(dataRoot, fileName, tag);
    const state = readCount(file);
    const known = loaded.get(file);
    if (!state.count || !known) return 0;
    if (known.size < REWRITE_FLOOR) return 0;
    if (state.count < known.size * REWRITE_RATIO) return 0;

    let descriptor = null;
    try {
        descriptor = fs.openSync(file, 'r');
        const head = Buffer.alloc(Math.min(1024, fs.statSync(file).size));
        const read = fs.readSync(descriptor, head, 0, head.length, 0);
        const header = parseHeader(head.subarray(0, read), read);
        if (!header) return 0;
        const recordSize = DIGEST_BYTES + header.dimensions * 4;
        const parts = [];
        let kept = 0;
        for (let index = 0; index < state.count; index += 1) {
            const record = Buffer.alloc(recordSize);
            fs.readSync(descriptor, record, 0, recordSize, header.size + index * recordSize);
            const digest = record.toString('hex', 0, DIGEST_BYTES);
            if (!semantic.vectorFor(digest, tag)) continue;
            parts.push(record);
            kept += 1;
        }
        fs.closeSync(descriptor);
        descriptor = null;
        if (!kept) return 0;
        const temporary = file + '.tmp';
        fs.writeFileSync(temporary, Buffer.concat([buildHeader(tag, header.dimensions)].concat(parts)));
        fs.renameSync(temporary, file);
        loaded.set(file, new Set(parts.map(function (part) {
            return part.toString('hex', 0, DIGEST_BYTES);
        })));
        return kept;
    } catch (error) {
        return 0;
    } finally {
        if (descriptor !== null) {
            try { fs.closeSync(descriptor); } catch (error) { /* nothing left to close */ }
        }
    }
}

/** Whether this chat has any stored vectors at all. One stat, so a list of chats stays cheap. */
function exists(dataRoot, fileName, options) {
    try {
        return fs.existsSync(fileFor(dataRoot, fileName, semantic.sourceOf(options && options.coreRoot)));
    } catch (error) {
        return false;
    }
}

/** How many records the file holds, without reading them. The page shows this as progress. */
function count(dataRoot, fileName, options) {
    const tag = semantic.sourceOf(options && options.coreRoot);
    return readCount(fileFor(dataRoot, fileName, tag)).count;
}

/** Forgets what this process loaded, so the next call reads the file again. */
function reset() {
    loaded.clear();
}

/**
 * How many of these texts the file already holds a vector for.
 *
 * Counted against the texts, not by the file's record total. An edited archive keeps vectors for
 * wording that no longer exists, so the record total can be larger than the work; and a vector can
 * leave the in-process cache after it is written, so the cache count can be smaller. Both wrong
 * answers were observed on a real device: a finished build read as 256 of 294 with the bar stuck
 * short of the end, while the file held every one of them.
 */
function countOf(dataRoot, fileName, texts, options) {
    const settings = options || {};
    const tag = semantic.sourceOf(settings.coreRoot);
    const file = fileFor(dataRoot, fileName, tag);
    const wanted = new Set();
    for (const text of texts || []) {
        const digest = semantic.digestOf(text);
        if (digest) wanted.add(digest);
    }
    if (!wanted.size) return 0;
    let descriptor = null;
    try {
        const stat = fs.statSync(file);
        if (!stat.size) return 0;
        descriptor = fs.openSync(file, 'r');
        const head = Buffer.alloc(Math.min(1024, stat.size));
        const read = fs.readSync(descriptor, head, 0, head.length, 0);
        const header = parseHeader(head.subarray(0, read), read);
        if (!header || header.tag !== tag) return 0;
        const recordSize = DIGEST_BYTES + header.dimensions * 4;
        const count = Math.floor((stat.size - header.size) / recordSize);
        const seen = new Set();
        const record = Buffer.alloc(DIGEST_BYTES);
        for (let index = 0; index < count; index += 1) {
            fs.readSync(descriptor, record, 0, DIGEST_BYTES, header.size + index * recordSize);
            const digest = record.toString('hex');
            if (!wanted.has(digest) || seen.has(digest)) continue;
            seen.add(digest);
        }
        return seen.size;
    } catch (error) {
        return 0;
    } finally {
        if (descriptor !== null) {
            try { fs.closeSync(descriptor); } catch (error) { /* nothing left to do */ }
        }
    }
}

/**
 * Drops every vector this chat has on disk, so the next pass computes them again.
 *
 * "Rebuild" and "build" were the same call: with every sentence already cached the pass finished
 * inside the same tick and the button read as dead. A reader who presses rebuild means it, and the
 * cost of honouring that is minutes of compute, not data.
 */
function clear(dataRoot, fileName, options) {
    const settings = options || {};
    const tag = semantic.sourceOf(settings.coreRoot);
    const file = fileFor(dataRoot, fileName, tag);
    loaded.delete(file);
    try {
        fs.unlinkSync(file);
        return true;
    } catch (error) {
        return false;
    }
}

module.exports = {
    fileFor: fileFor,
    exists: exists,
    count: count,
    countOf: countOf,
    clear: clear,
    load: load,
    flush: flush,
    compact: compact,
    reset: reset,
};
