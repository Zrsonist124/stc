'use strict';
// Structured facts: subject, predicate, value, and the floors the value held for.
//
// A free-text entry is readable but cannot answer "what is X's Y now" or "when did that change".
// The old database stored facts as subject/predicate/value with a validity range, which is what
// let a page say one subject, one attribute, one current value and the floors it held for. This
// module is that row, written by the consolidation pass and superseded like the state units.

const crypto = require('node:crypto');

const MAX_FACTS = 600;
const SUBJECT_MAX = 16;
const PREDICATE_MAX = 12;
const VALUE_MAX = 90;

function clip(text, limit) {
    const value = String(text === undefined || text === null ? '' : text)
        .replace(/[<>]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    return value.length > limit ? value.slice(0, limit) : value;
}

// The same attribute arrives under several names: one pass calls it the dwelling, the next calls
// it where somebody lives, a preset table has a third word for it. Left alone they become three
// rows that never supersede each other, so the prompt places a character in two rooms at once.
// The map is deliberately short and about roleplay vocabulary, not general synonyms.
const PREDICATE_ALIASES = new Map([
    ['居住地', '所在地'], ['住址', '所在地'], ['住在', '所在地'], ['所在', '所在地'], ['位置', '所在地'],
    ['职业', '身份'], ['身份/职业', '身份'], ['职位', '身份'],
    ['昵称', '别名'], ['绰号', '别名'], ['外号', '别名'], ['称呼', '别名'],
    ['持有者', '持有'], ['归属', '持有'],
    ['情绪', '心情'], ['态度', '心情'],
]);

function normalizePredicate(raw) {
    const text = clip(raw, PREDICATE_MAX);
    return PREDICATE_ALIASES.get(text) || text || '相关';
}

function factId(chatId, subject, predicate, value) {
    return crypto.createHash('sha1')
        .update([chatId || '', subject, predicate, value].join('\u0000'))
        .digest('hex')
        .slice(0, 12);
}

/**
 * One fact from the model's answer. The subject and the value are the two fields that carry the
 * meaning; a predicate-less fact falls back to a neutral one rather than being dropped, because a
 * subject and a value still say something while an empty row says nothing.
 */
function normalize(raw, slice, chatId, now) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const subject = clip(raw.subject, SUBJECT_MAX);
    const value = clip(raw.value, VALUE_MAX);
    if (!subject || !value) return null;
    const predicate = normalizePredicate(raw.predicate);
    const confidence = Number(raw.confidence);
    return {
        id: factId(chatId, subject, predicate, value),
        subject: subject,
        predicate: predicate,
        value: value,
        from: slice.from,
        to: null,
        seen: slice.to,
        confidence: Number.isFinite(confidence) ? Math.min(Math.max(confidence, 0), 1) : 0.8,
        source: 'consolidation',
        at: now,
    };
}

/**
 * Folds new facts in. One open value per subject+predicate: a different value closes the old row
 * at the floor before the new one, the same value only refreshes the confirmation floor. A fact
 * whose value came back after being replaced opens a fresh row and leaves the old range intact.
 */
function applyFacts(facts, incoming, slice, restarted) {
    const list = restarted ? [] : (Array.isArray(facts) ? facts.map(function (row) {
        return Object.assign({}, row);
    }) : []);
    for (const next of Array.isArray(incoming) ? incoming : []) {
        if (!next) continue;
        let active = null;
        for (let index = list.length - 1; index >= 0; index -= 1) {
            const row = list[index];
            if (row.to === null && row.subject === next.subject && row.predicate === next.predicate) {
                active = row;
                break;
            }
        }
        if (active && active.value === next.value) {
            active.seen = slice.to;
            active.confidence = Math.max(active.confidence || 0.8, next.confidence || 0.8);
            continue;
        }
        if (active) {
            // The old value ends on the floor before this slice, unless it was created inside this
            // slice: then it was never true on a floor of its own, and ending it one floor earlier
            // would put its end before its start, a range that reads backwards on the page.
            active.to = active.from >= slice.from ? active.from : Math.max(slice.from - 1, active.from);
        }
        list.push(next);
    }
    return list.slice(-MAX_FACTS);
}

/** The open value of every subject+predicate, newest write last. */
function active(facts) {
    return (Array.isArray(facts) ? facts : []).filter(function (row) {
        return row && row.to === null;
    });
}

/**
 * The lines for the prompt: one per fact, the subject repeated on purpose so a line keeps its
 * owner when the list is cut in the middle. Facts about someone on stage go first.
 */
function render(facts, people, limit, budgetChars) {
    const list = active(facts);
    const onStage = new Set((Array.isArray(people) ? people : []).filter(Boolean));
    const scored = list.map(function (row, index) {
        return {
            row: row,
            score: (onStage.has(row.subject) ? 2 : 0) + (index / Math.max(list.length, 1)),
            index: index,
        };
    });
    scored.sort(function (a, b) { return b.score - a.score; });
    const budget = typeof budgetChars === 'number' && budgetChars > 0 ? budgetChars : 300;
    const rows = [];
    let used = 0;
    for (const entry of scored) {
        if (rows.length >= (limit || 6)) break;
        const row = entry.row;
        const line = '- ' + row.subject + '｜' + row.predicate + '：' + row.value;
        if (used + line.length + 1 > budget) continue;
        rows.push(line);
        used += line.length + 1;
    }
    return rows;
}

module.exports = {
    MAX_FACTS: MAX_FACTS,
    PREDICATE_ALIASES: PREDICATE_ALIASES,
    normalizePredicate: normalizePredicate,
    normalize: normalize,
    applyFacts: applyFacts,
    active: active,
    render: render,
};
