'use strict';
// What a time word in the reader's line is pointing at, expressed as a preference over floors.
//
// "Yesterday" in a roleplay turn means yesterday in the story, not on the wall clock. The chat's
// own timestamps are therefore useless as an anchor: a chat written last July can be nine months
// into its own May. The archive does carry story time, one row per stretch, in the scene dates the
// consolidation pass writes. That timeline is the anchor.
//
// Everything here is allowed to fail. A scene date the parser cannot read, a timeline with a
// single row, a word this file has never seen — each returns a neutral preference, and the ranking
// then behaves exactly as it did before the file existed. Guessing wrong is worse than not
// guessing, because a wrong window hides the turn that actually answers the question.

const DAY = 86400000;
// A date the reader named is a strong signal: the turns inside that day are what was asked for,
// and a turn outside it is very unlikely to be the answer.
const IN_DATE = 2.4;
const OUT_OF_DATE = 0.5;
// Direction words are weaker: they narrow the order without naming a window, so they tilt it
// rather than deciding it.
const DIRECTION_BOOST = 1.2;
const NOW_BOOST = 1.5;
const LAST_BOOST = 0.8;

// Longest first, so the two-day and two-week forms are read before the one-day and one-week ones.
const DAY_WORDS = [
    { offset: -14, re: /上上(?:个)?(?:周|星期|礼拜)/ },
    { offset: -7, re: /上(?:个)?(?:周|星期|礼拜)/ },
    { offset: -3, re: /大前天/ },
    { offset: -2, re: /前天/ },
    { offset: -1, re: /昨天|昨日|昨晚|昨夜|昨儿|昨晚上/ },
    { offset: 0, re: /今天|今日|今晚|今早|今夜/ },
    { offset: 1, re: /明天|明日|明早|明晚/ },
];

const NOW_WORDS = /刚才|刚刚|现在|此刻|眼下|这会儿|这一刻/;
const LAST_WORDS = /上次|上回|上一次|上一回/;
const EARLIER_WORDS = /第一次|头一次|最早|最初|一开始|起初|早先|以前|从前|当年|原先/;
const LATER_WORDS = /后来|之后|随后|接下来|从那以后|自那以后/;

/** A year-month-day style date, or null. The year is optional; a bare weekday name is not a date. */
function parseDate(text) {
    const value = String(text || '');
    let match = /(\d{4})\s*[年\-\/.]\s*(\d{1,2})\s*[月\-\/.]\s*(\d{1,2})/.exec(value);
    if (match) {
        return { y: Number(match[1]), m: Number(match[2]), d: Number(match[3]) };
    }
    match = /(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/.exec(value);
    if (match) {
        return { y: null, m: Number(match[1]), d: Number(match[2]) };
    }
    return null;
}

function dayNumber(date, fallbackYear) {
    if (!date) return null;
    const year = date.y === null || date.y === undefined ? fallbackYear : date.y;
    if (!year) return null;
    return Math.floor(Date.UTC(year, date.m - 1, date.d) / DAY);
}

/**
 * The archive's own timeline, anchored on its last known date. Scenes arrive in floor order, so
 * the last readable one is "now" in the story.
 */
function timeline(scenes) {
    const rows = [];
    const list = Array.isArray(scenes) ? scenes : [];
    for (const scene of list) {
        if (!scene || typeof scene.from !== 'number') continue;
        const date = parseDate(scene.date);
        if (!date) continue;
        const to = typeof scene.to === 'number' ? scene.to : scene.from;
        rows.push({ from: Math.min(scene.from, to), to: Math.max(scene.from, to), date: date });
    }
    rows.sort(function (a, b) { return a.from - b.from; });
    if (!rows.length) return null;
    let year = null;
    for (let index = rows.length - 1; index >= 0 && year === null; index -= 1) {
        if (rows[index].date.y !== null) year = rows[index].date.y;
    }
    const anchor = rows[rows.length - 1];
    const anchorDay = dayNumber(anchor.date, year);
    if (anchorDay === null) return null;
    return { rows: rows, year: year, anchorDay: anchorDay, anchorIndex: rows.length - 1 };
}

/** The time cue in a line, resolved as far as the words alone allow. */
function parse(text) {
    const value = String(text || '').slice(-400);
    if (!value) return { date: null, dir: null, hit: '' };
    for (const word of DAY_WORDS) {
        if (word.re.test(value)) {
            return { date: { offset: word.offset }, dir: null, hit: word.re.exec(value)[0] };
        }
    }
    if (NOW_WORDS.test(value)) {
        return { date: null, dir: 'now', hit: NOW_WORDS.exec(value)[0] };
    }
    if (LAST_WORDS.test(value)) {
        return { date: null, dir: 'last', hit: LAST_WORDS.exec(value)[0] };
    }
    const earlier = EARLIER_WORDS.test(value);
    const later = LATER_WORDS.test(value);
    // A line that asks for an earlier and a later anchor at once wants a sequence, which this
    // file cannot answer. Neutral is the honest answer; biasing either end would silently pick
    // half of what was asked.
    if (earlier && later) return { date: null, dir: null, hit: '' };
    if (earlier) return { date: null, dir: 'earlier', hit: EARLIER_WORDS.exec(value)[0] };
    if (later) return { date: null, dir: 'later', hit: LATER_WORDS.exec(value)[0] };
    return { date: null, dir: null, hit: '' };
}

function clamp(value, low, high) {
    return Math.min(Math.max(value, low), high);
}

/**
 * The multiplier for one row's floor span. `maxLayer` is the highest floor the archive knows, used
 * only to place the row on the earlier-later axis it already sits on.
 */
function bias(parsed, scenes, maxLayer) {
    const none = { at: function () { return 1; }, note: '', hit: '' };
    if (!parsed || (!parsed.date && !parsed.dir)) return none;
    const line = timeline(scenes);
    const span = typeof maxLayer === 'number' && maxLayer > 0 ? maxLayer : 1;

    if (parsed.date) {
        if (!line) return none;
        const target = line.anchorDay + parsed.date.offset;
        const hits = line.rows.filter(function (row) {
            return dayNumber(row.date, line.year) === target;
        });
        // The day the reader named is not in the archive: the scenes may simply not cover it, so
        // there is nothing to prefer and nothing to punish.
        if (!hits.length) return none;
        const inside = function (from, to) {
            if (typeof from !== 'number') return false;
            const low = Math.min(from, typeof to === 'number' ? to : from);
            const high = Math.max(from, typeof to === 'number' ? to : from);
            return hits.some(function (row) { return high >= row.from && low <= row.to; });
        };
        return {
            at: function (from, to) { return inside(from, to) ? IN_DATE : OUT_OF_DATE; },
            note: '时间·' + parsed.hit,
            hit: parsed.hit,
        };
    }

    const strength = parsed.dir === 'now' ? NOW_BOOST
        : (parsed.dir === 'last' ? LAST_BOOST : DIRECTION_BOOST);
    const up = parsed.dir === 'later' || parsed.dir === 'now' || parsed.dir === 'last';
    return {
        at: function (from, to) {
            if (typeof from !== 'number') return 1;
            const mid = ((from + (typeof to === 'number' ? to : from)) / 2) / span;
            const place = clamp(up ? mid : 1 - mid, 0, 1);
            return 1 + strength * place;
        },
        note: '时间·' + parsed.hit,
        hit: parsed.hit,
    };
}

module.exports = {
    parseDate: parseDate,
    timeline: timeline,
    parse: parse,
    bias: bias,
    IN_DATE: IN_DATE,
    OUT_OF_DATE: OUT_OF_DATE,
};
