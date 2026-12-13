'use strict';
// The character card's world book, read for one thing only: the trigger words its author wrote for
// each person.
//
// The tavern already injects whichever entry a line triggers, so copying bodies in would pay twice
// and crowd the prompt. What it never tells the archive is that a title and a name are the same
// person, and without that pair a line addressed to the title reaches nothing she did.
//
// Only entries that mention exactly one known person are used. A world book is mostly places,
// objects and rules; taking their trigger words as names would send a search for a place into somebody's
// biography, and a wrong pair is worse than a missing one because it is invisible.

const fs = require('node:fs');
const path = require('node:path');

const MAX_PAIRS = 40;
const MAX_KEY_LENGTH = 8;
const MAX_ENTRY_CHARS = 4000;

/** Parsed cards and world files, keyed by path, invalidated by mtime and size. */
const cardCache = new Map();
const worldCache = new Map();

function freshRead(cache, file, parse) {
    let stat;
    try {
        stat = fs.statSync(file);
    } catch (error) {
        return null;
    }
    const known = cache.get(file);
    if (known && known.mtimeMs === stat.mtimeMs && known.size === stat.size) return known.value;
    let value = null;
    try {
        value = parse(file);
    } catch (error) {
        value = null;
    }
    cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, value: value });
    return value;
}

/**
 * The JSON card stored in a character PNG.
 *
 * SillyTavern writes it into a PNG text chunk as base64, under `chara` (a v2 card) or `ccv3`.
 * Reading the chunk directly keeps this independent of the card library's version.
 */
function pngCard(file) {
    const buffer = fs.readFileSync(file);
    if (buffer.length < 16) return null;
    if (buffer.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return null;
    let offset = 8;
    while (offset + 8 <= buffer.length) {
        const length = buffer.readUInt32BE(offset);
        const type = buffer.toString('ascii', offset + 4, offset + 8);
        const start = offset + 8;
        if (start + length + 4 > buffer.length) return null;
        if (type === 'tEXt' || type === 'iTXt') {
            const chunk = buffer.subarray(start, start + length);
            const zero = chunk.indexOf(0);
            if (zero > 0) {
                const keyword = chunk.toString('latin1', 0, zero);
                if (keyword === 'chara' || keyword === 'ccv3') {
                    // tEXt keeps the payload right after the keyword; iTXt puts a compression flag,
                    // a method, and two more null-terminated strings in between.
                    let payload = chunk.subarray(zero + 1);
                    if (type === 'iTXt') {
                        const flag = payload[0];
                        if (flag === 1) return null;
                        let at = 2;
                        const language = payload.indexOf(0, at);
                        if (language < 0) return null;
                        at = language + 1;
                        const translated = payload.indexOf(0, at);
                        if (translated < 0) return null;
                        payload = payload.subarray(translated + 1);
                    }
                    try {
                        return JSON.parse(Buffer.from(payload.toString('latin1'), 'base64').toString('utf8'));
                    } catch (error) {
                        return null;
                    }
                }
            }
        }
        if (type === 'IEND') return null;
        offset = start + length + 4;
    }
    return null;
}

function cardOf(coreDir, characterId) {
    if (!characterId) return null;
    const dir = path.join(coreDir, 'data', 'default-user', 'characters');
    const base = String(characterId).replace(/\.(png|jpe?g|webp)$/i, '');
    return freshRead(cardCache, path.join(dir, base + '.png'), pngCard)
        || freshRead(cardCache, path.join(dir, base + '.json'), function (file) {
            return JSON.parse(fs.readFileSync(file, 'utf8'));
        });
}

/** Which world book the card is bound to, and any book stored inside the card itself. */
function worldOfCard(card) {
    if (!card) return { name: '', book: null };
    const data = card.data && typeof card.data === 'object' ? card.data : card;
    const extensions = data.extensions && typeof data.extensions === 'object' ? data.extensions : {};
    const name = String(extensions.world || extensions.world_info || '').trim();
    const book = data.character_book || card.character_book || null;
    return { name: name, book: book };
}

function normalizeEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (raw.disable === true || raw.enabled === false) return null;
    const keys = Array.isArray(raw.key) ? raw.key : (Array.isArray(raw.keys) ? raw.keys : []);
    return {
        keys: keys.map(function (key) { return String(key || '').trim(); }).filter(Boolean),
        title: String(raw.comment || raw.name || '').trim(),
        content: String(raw.content || '').slice(0, MAX_ENTRY_CHARS),
    };
}

function entriesFromBook(book) {
    if (!book || !book.entries) return [];
    const list = Array.isArray(book.entries) ? book.entries : Object.values(book.entries);
    return list.map(normalizeEntry).filter(Boolean);
}

function entriesFromFile(file) {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return entriesFromBook(raw);
}

/**
 * The names this card's world book uses for the people already in the archive.
 *
 * A pair is kept only when the entry mentions exactly one known person: an entry about the town that
 * happens to name three residents says nothing about what those three are called.
 */
/**
 * The people this chat has actually put on stage.
 *
 * Not the tag vocabulary and not the entity list: a state slot can be written for anything the model
 * chose to track, and a world book paired against those turns "the plague" or "the world" into a
 * person with a biography. A scene's cast is the only list where every entry walked into a room.
 */
function knownPeople(memory, extra) {
    if (!memory) return [];
    const out = new Set();
    (Array.isArray(memory.scenes) ? memory.scenes : []).forEach(function (scene) {
        if (!scene) return;
        (Array.isArray(scene.present) ? scene.present : []).forEach(function (name) {
            const clean = String(name || '').trim();
            if (clean.length > 1) out.add(clean);
        });
    });
    (Array.isArray(extra) ? extra : []).forEach(function (name) {
        const clean = String(name || '').trim();
        if (clean.length > 1) out.add(clean);
    });
    return Array.from(out);
}

/** What an entry is about: its heading and its text. Its trigger words are what it teaches, not evidence. */
function bodyOf(entry) {
    return String(entry.title || '') + '\n' + String(entry.content || '');
}

// Trigger words are topics, not forms of address: a book describes a faction and keys the entry
// "soldiers", which says nothing about what anyone calls its leader. Two kinds of evidence survive
// that problem — the entry itself saying one name is a way of addressing the other, and two names
// so close they are the same name written twice.
const CALL_MARKER = /(?:又称|又名|亦称|也作|别称|绰号|外号|简称|称呼|称|叫|唤|名为|即是|也就是)/;

function definesAddress(body, alias, owner) {
    let at = body.indexOf(alias);
    while (at >= 0) {
        const window = body.slice(Math.max(0, at - 14), at + alias.length + 14);
        if (window.indexOf(owner) >= 0 && CALL_MARKER.test(window)) return true;
        at = body.indexOf(alias, at + 1);
    }
    return false;
}

/** The same name spelled two ways, or a one-character nickname: one shared character, no more. */
function looksAlike(alias, owner) {
    if (Math.abs(alias.length - owner.length) > 1) return false;
    let shared = 0;
    for (const character of alias) {
        if (owner.indexOf(character) >= 0) shared += 1;
    }
    return shared >= 1 && shared >= Math.min(alias.length, owner.length) - 1;
}

function aliasPairs(entries, cast) {
    const names = new Set((Array.isArray(cast) ? cast : [])
        .map(function (name) { return String(name || '').trim(); })
        .filter(function (name) { return name.length > 1; }));
    if (!names.size) return [];
    const pairs = [];
    const seen = new Set();
    for (const entry of Array.isArray(entries) ? entries : []) {
        if (!entry) continue;
        const body = bodyOf(entry);
        const mentioned = [];
        names.forEach(function (name) {
            if (body.indexOf(name) >= 0) mentioned.push(name);
        });
        if (mentioned.length !== 1) continue;
        const owner = mentioned[0];
        for (const key of entry.keys) {
            // The name itself is not an alias, and a key that contains the name is a heading
            // (a heading like "<name>'s history") rather than a way of addressing her.
            if (key === owner || key.length < 2 || key.length > MAX_KEY_LENGTH) continue;
            if (key.indexOf(owner) >= 0) continue;
            if (/[，。、；：!？?！\s]/.test(key)) continue;
            if (!definesAddress(body, key, owner) && !looksAlike(key, owner)) continue;
            const signature = key + '\u0000' + owner;
            if (seen.has(signature)) continue;
            seen.add(signature);
            pairs.push([key, owner]);
            if (pairs.length >= MAX_PAIRS) return pairs;
        }
    }
    return pairs;
}

/**
 * How the entries were judged, for the page: "no pairs" is the normal answer for a book of places,
 * and without these counts it reads as a broken reader rather than as a book about towns.
 */
function survey(entries, cast) {
    const names = (Array.isArray(cast) ? cast : [])
        .map(function (name) { return String(name || '').trim(); })
        .filter(function (name) { return name.length > 1; });
    const out = { entries: 0, one: 0, none: 0, many: 0 };
    for (const entry of Array.isArray(entries) ? entries : []) {
        if (!entry) continue;
        out.entries += 1;
        const body = bodyOf(entry);
        let found = 0;
        names.forEach(function (name) {
            if (body.indexOf(name) >= 0) found += 1;
        });
        if (found === 0) out.none += 1;
        else if (found === 1) out.one += 1;
        else out.many += 1;
    }
    return out;
}

/**
 * Everything this character's world book can teach about its cast. Empty on any failure: a missing
 * card or an unreadable file is not a reason for a turn to fail, only for the table to stay short.
 */
function aliasesFor(coreDir, characterId, cast) {
    try {
        const card = cardOf(coreDir, characterId);
        const world = worldOfCard(card);
        const entries = entriesFromBook(world.book).slice();
        if (world.name) {
            const file = path.join(coreDir, 'data', 'default-user', 'worlds', world.name + '.json');
            const fromDisk = freshRead(worldCache, file, entriesFromFile);
            if (Array.isArray(fromDisk)) entries.push.apply(entries, fromDisk);
        }
        return {
            world: world.name,
            entries: entries.length,
            counts: survey(entries, cast),
            pairs: aliasPairs(entries, cast),
        };
    } catch (error) {
        return { world: '', entries: 0, counts: null, pairs: [] };
    }
}

/**
 * What the book says about one person, cut to fit.
 *
 * Used only when the archive has nothing on them: a newly named character with no rows yet is the
 * one case where a line of the author's own text is better than an empty card. The tavern injects
 * whole entries on its own trigger words, so this is for the gap where the line names somebody
 * whose entry is not triggering — not a second copy of what is already in the prompt.
 */
function excerptFor(coreDir, characterId, name, limit) {
    const who = String(name || '').trim();
    if (!who) return '';
    try {
        const card = cardOf(coreDir, characterId);
        const world = worldOfCard(card);
        const entries = entriesFromBook(world.book).slice();
        if (world.name) {
            const file = path.join(coreDir, 'data', 'default-user', 'worlds', world.name + '.json');
            const fromDisk = freshRead(worldCache, file, entriesFromFile);
            if (Array.isArray(fromDisk)) entries.push.apply(entries, fromDisk);
        }
        for (const entry of entries) {
            const at = String(entry.content || '').indexOf(who);
            if (at < 0) continue;
            const body = String(entry.content || '').slice(at).replace(/\s+/g, ' ').trim();
            if (!body) continue;
            const cap = Math.max(60, limit || 220);
            return body.length > cap ? body.slice(0, cap).replace(/[，、；,]?$/, '') + '…' : body;
        }
        return '';
    } catch (error) {
        return '';
    }
}

module.exports = {
    aliasesFor: aliasesFor,
    knownPeople: knownPeople,
    excerptFor: excerptFor,
    aliasPairs: aliasPairs,
    cardOf: cardOf,
    worldOfCard: worldOfCard,
    entriesFromBook: entriesFromBook,
};
