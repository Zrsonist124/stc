'use strict';
// Equivalences between the words a reader types and the words this particular chat uses for the
// same thing.
//
// The static lexicon covers generic roleplay vocabulary, and that is all it can cover. It cannot
// know that this chat names one school twice, that a kinship word and a named father are one
// person, or that a lock and the same lock described by its owner are the same object. The
// consolidation model reads the slice and already knows all of that, so the cheapest place to
// learn a pair is the answer it is writing anyway. One array, a few pairs, no extra call and no
// extra tokens beyond a dozen characters.
//
// A pair is stored as two short strings. Retrieval adds the counterpart's bigrams at a discount,
// which means a learned pair can widen a query but can never outrank the words the reader
// actually typed. Nothing is learned from the reader's own phrasing, so a wrong pair costs a bit
// of precision in one query and nothing else.

const MAX_BRIDGES = 400;
const PER_SLICE = 6;
const SIDE_MAX = 10;
const ADD_WEIGHT = 0.55;
// A query is a sentence, not a thesaurus: past a couple of dozen added grams every extra one is
// budget spent on a guess.
const MAX_ADDED = 24;

/** Two-character grams, the same unit retrieval indexes on. */
function grams(text) {
    const out = [];
    const value = String(text || '');
    const latin = value.toLowerCase().match(/[a-z0-9_]{2,}/g);
    if (latin) out.push.apply(out, latin);
    const cjk = value.replace(/[\s，。；：！？、"'"“”‘’（）()《》【】]/g, '');
    for (let i = 0; i < cjk.length - 1; i += 1) {
        const pair = cjk.slice(i, i + 2);
        if (/^[\u4e00-\u9fff]{2}$/.test(pair)) out.push(pair);
    }
    return out;
}

function side(value) {
    const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
    if (!text || text.length > SIDE_MAX) return '';
    return text;
}

/** The model's array, validated. Anything malformed is dropped rather than repaired. */
function normalize(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const item of raw) {
        if (!Array.isArray(item) || item.length < 2) continue;
        const a = side(item[0]);
        const b = side(item[1]);
        if (!a || !b || a === b) continue;
        out.push({ a: a, b: b });
        if (out.length >= PER_SLICE) break;
    }
    return out;
}

function keyOf(pair) {
    return [pair.a, pair.b].sort().join('\u0000');
}

/**
 * Folds new pairs in. The newest pair for a given two terms wins, because the same chat renames
 * things over time and the later name is the one the next turn will use.
 */
function merge(existing, incoming) {
    const list = [];
    const seen = new Set();
    const all = (Array.isArray(existing) ? existing.filter(function (pair) {
        return pair && typeof pair.a === 'string' && typeof pair.b === 'string';
    }) : []).concat(Array.isArray(incoming) ? incoming : []);
    // Walk backwards so a later duplicate replaces an earlier one, then restore reading order.
    for (let index = all.length - 1; index >= 0; index -= 1) {
        const key = keyOf(all[index]);
        if (seen.has(key)) continue;
        seen.add(key);
        list.push(all[index]);
    }
    list.reverse();
    return list.slice(-MAX_BRIDGES);
}

/**
 * Whether the query already says this side. A two-character side is found through the weighted
 * grams; a single character cannot be a gram, so it is looked for in the line itself.
 */
function touches(text, weights, query) {
    const list = grams(text);
    if (!list.length) return String(text).length === 1 && String(query || '').indexOf(text) >= 0;
    for (let index = 0; index < list.length; index += 1) {
        if ((weights.get(list[index]) || 0) >= 1) return true;
    }
    return false;
}

/**
 * Widens a weighted query with the other side of every pair it touches. `learned` is returned so
 * the caller can tell a turn that matched through a bridge from one that matched through the
 * reader's own words: only the second kind may satisfy the direct-word gate on its own.
 */
function widen(weights, list, query) {
    const out = new Map(weights instanceof Map ? weights : new Map());
    const learned = new Set();
    // The whole counterpart strings, not just their grams: a turn that carries the exact learned
    // name is a real paraphrase hit, while a turn that merely shares one bigram of it is not.
    const targets = [];
    if (!Array.isArray(list) || !list.length) return { weights: out, learned: learned, targets: targets };
    for (const pair of list) {
        if (!pair || learned.size >= MAX_ADDED) break;
        const aHit = touches(pair.a, out, query);
        const bHit = touches(pair.b, out, query);
        // Both sides present means the reader already said it twice; neither means this pair is
        // not about this question. Only one side in is the case worth widening.
        if (aHit === bHit) continue;
        const target = aHit ? pair.b : pair.a;
        if (targets.indexOf(target) < 0) targets.push(target);
        for (const gram of grams(target)) {
            if (out.has(gram)) continue;
            out.set(gram, ADD_WEIGHT);
            learned.add(gram);
            if (learned.size >= MAX_ADDED) break;
        }
    }
    return { weights: out, learned: learned, targets: targets };
}

module.exports = {
    MAX_BRIDGES: MAX_BRIDGES,
    PER_SLICE: PER_SLICE,
    ADD_WEIGHT: ADD_WEIGHT,
    grams: grams,
    normalize: normalize,
    merge: merge,
    widen: widen,
};
