'use strict';
// Scene records: one row per stretch of chat, with the four things a reader asks about it — when,
// where, who, and what happened.
//
// The digest keeps the arc and the entries keep the facts, but neither says "on the night of the
// twelfth, in the woodshed, with those three people, this is what changed". That is the row the old
// database showed and the one the page could not answer any more; it is also the row a timeline,
// a graph and a "where were we" question all read from.
//
// Written by the consolidation pass, one scene per slice, and stored as plain JSON next to the
// digest so a hand repair is still possible.

const crypto = require('node:crypto');

const MAX_SCENES = 200;
const LOCATION_MAX = 24;
const DATE_MAX = 20;
const TIME_MAX = 16;
const SUMMARY_MAX = 280;
const EVENT_MAX = 120;
const QUOTE_MAX = 60;
const PRESENT_MAX = 10;

function clip(text, limit) {
    const value = String(text === undefined || text === null ? '' : text)
        .replace(/[<>]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    return value.length > limit ? value.slice(0, limit) : value;
}

function sceneId(chatId, slice) {
    return crypto.createHash('sha1')
        .update(String(chatId || '') + '\u0000scene\u0000' + slice.from + '\u0000' + slice.to)
        .digest('hex')
        .slice(0, 12);
}

/**
 * Turns the model's scene object into a row. A scene without a place is still worth keeping — the
 * slice may be pure dialogue in a place already established — so location may stay empty; a scene
 * with neither a summary nor an event is not.
 */
function normalize(raw, slice, chatId, now) {
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const summary = clip(source.summary, SUMMARY_MAX);
    const event = clip(source.event, EVENT_MAX);
    if (!summary && !event) return null;
    // What was actually said. A summary keeps outcomes; a line of dialogue is the thing a reader
    // asks for by name ("what did she say then") and the one detail no paraphrase can restore.
    const quote = clip(source.quote, QUOTE_MAX);
    const names = function (value) {
        return Array.isArray(value)
            ? value
                .map(function (name) { return clip(name, 12); })
                .filter(Boolean)
                .slice(0, PRESENT_MAX)
            : [];
    };
    const present = names(source.present);
    // Who arrived or left inside this stretch. A cast that never changed leaves both empty, and
    // the row then reads as a plain snapshot. Someone the row says arrived was in the stretch
    // even if the snapshot forgot them, so the two lists are merged here.
    const entered = names(source.entered);
    const left = names(source.left);
    for (const name of entered) {
        if (present.indexOf(name) < 0 && present.length < PRESENT_MAX) present.push(name);
    }
    return {
        id: sceneId(chatId, slice),
        from: slice.from,
        to: slice.to,
        location: clip(source.location, LOCATION_MAX),
        date: clip(source.date, DATE_MAX),
        time: clip(source.time, TIME_MAX),
        present: present,
        entered: entered,
        left: left,
        summary: summary,
        event: event,
        quote: quote,
        at: now,
    };
}

/** Newest last. A re-pass over the same range replaces its row instead of stacking a duplicate. */
function merge(scenes, scene) {
    const list = Array.isArray(scenes) ? scenes.slice() : [];
    if (!scene) return list;
    const index = list.findIndex(function (row) { return row && row.id === scene.id; });
    if (index >= 0) list[index] = scene;
    else list.push(scene);
    list.sort(function (a, b) { return (a.from || 0) - (b.from || 0); });
    return list.slice(-MAX_SCENES);
}

function whenOf(scene) {
    return [scene.date, scene.time].filter(Boolean).join(' ');
}

/** One line per scene, newest last; `limit` counts rows, the budget counts characters. */
function render(scenes, limit, budgetChars) {
    const list = (Array.isArray(scenes) ? scenes : []).filter(function (scene) {
        return scene && (scene.summary || scene.event);
    });
    const budget = typeof budgetChars === 'number' && budgetChars > 0 ? budgetChars : 400;
    const rows = [];
    let used = 0;
    for (let index = list.length - 1; index >= 0 && rows.length < (limit || 2); index -= 1) {
        const scene = list[index];
        const head = ['第 ' + (scene.from + 1) + '–' + (scene.to + 1) + ' 层'];
        const when = whenOf(scene);
        if (when) head.push(when);
        if (scene.location) head.push(scene.location);
        if (scene.present && scene.present.length) {
            const movement = [];
            if (scene.entered && scene.entered.length) movement.push('进 ' + scene.entered.join('、'));
            if (scene.left && scene.left.length) movement.push('出 ' + scene.left.join('、'));
            head.push('在场 ' + scene.present.join('、') + (movement.length ? '（' + movement.join('；') + '）' : ''));
        }
        const body = scene.event || scene.summary;
        // The quote is the one line someone actually said; only the newest stretch carries it,
        // or the quotes eat the share that the older stretches need for their facts.
        const said = index === list.length - 1 && scene.quote
            ? '；说过："' + String(scene.quote).trim() + '"'
            : '';
        const line = '- ' + head.join('｜') + '：' + body + said;
        if (used + line.length + 1 > budget) continue;
        rows.unshift(line);
        used += line.length + 1;
    }
    if (!rows.length) return '';
    return '<memory-scenes>\n历史场景（由早到晚，不代表当前；最新对话优先）：\n' + rows.join('\n') + '\n</memory-scenes>';
}

module.exports = {
    MAX_SCENES: MAX_SCENES,
    normalize: normalize,
    merge: merge,
    render: render,
    whenOf: whenOf,
};
