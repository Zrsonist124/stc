'use strict';
// The story so far, as a chain of passages instead of one rewritten blob.
//
// One cumulative summary is rewritten by every pass, and each rewrite squeezes the older story a
// little harder: by the tenth pass the first week is a clause, by the twentieth it is gone. The
// archive gets better at the recent and worse at the old. A passage is written once, by the pass
// that read those floors, and never summarized again — so the beginning keeps its own words.
//
// Nothing is compressed twice. The folded arcs cover what the kept passages no longer reach, and a
// passage that has once been written is never summarized again.

// The prompt version that writes passages. Rows below it hold the older shape: each one is a
// snapshot of the whole story up to its own floor, so showing two of them repeats the same
// paragraph with a different ending.
const PASSAGE_VERSION = 12;

// How many older passages the block shows in full before the arcs take over. Three covers a long
// evening of play; beyond that the folded arcs are the cheaper way to keep the beginning in view.
const PASSAGES_IN_BLOCK = 3;

function rowsOf(memory) {
    const rows = Array.isArray(memory && memory.summaries) ? memory.summaries : [];
    return rows.filter(function (row) {
        return row && typeof row.text === 'string' && row.text.trim();
    });
}

function isPassage(row) {
    return Number(row && row.v ? row.v : 0) >= PASSAGE_VERSION;
}

/**
 * The narrative lines for the prompt block, oldest first.
 *
 * Returns only what the caller has not already rendered: the arcs are deliberately absent, because
 * the block prints those under their own label.
 */
function chain(memory, options) {
    const settings = options || {};
    const keep = typeof settings.passages === 'number' ? settings.passages : PASSAGES_IN_BLOCK;
    const rows = rowsOf(memory);
    const written = rows.filter(isPassage);
    if (!written.length) {
        // An archive written before passages existed: one paragraph is all there is.
        return memory && typeof memory.digest === 'string' && memory.digest.trim()
            ? [memory.digest.trim()]
            : [];
    }
    const lines = [];
    // The newest snapshot from before passages covers everything up to the floor where the chain
    // starts. Keeping it in front is what carries the earlier story across the upgrade: without it
    // a long chat would open on the upgrade day and lose every week before it.
    const legacy = rows.filter(function (row) { return !isPassage(row); })
        .sort(function (a, b) { return Number(a.to || 0) - Number(b.to || 0); })
        .pop();
    if (legacy && legacy.text.trim()) lines.push(legacy.text.trim());
    for (const row of written.slice(-Math.max(1, keep))) lines.push(row.text.trim());
    return lines;
}

/**
 * The recap the pass itself reads before it summarizes a slice: arcs first, then the passages, so
 * it knows what has already been said and writes only the difference.
 */
function recap(memory, chars) {
    const limit = typeof chars === 'number' && chars > 0 ? chars : 1500;
    const parts = [];
    const arcs = Array.isArray(memory && memory.arcs) ? memory.arcs : [];
    for (const arc of arcs) {
        if (!arc || !arc.text) continue;
        parts.push('Earlier: ' + String(arc.text).trim());
    }
    for (const line of chain(memory, { passages: PASSAGES_IN_BLOCK + 2 })) {
        parts.push('Recently: ' + line);
    }
    if (!parts.length) return '';
    let text = parts.join('\n');
    if (text.length > limit) text = text.slice(text.length - limit);
    return text;
}

module.exports = {
    PASSAGE_VERSION: PASSAGE_VERSION,
    PASSAGES_IN_BLOCK: PASSAGES_IN_BLOCK,
    chain: chain,
    recap: recap,
    isPassage: isPassage,
};
