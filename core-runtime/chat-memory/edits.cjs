'use strict';
// The three edits a reader makes to a memory that a pass cannot make for them: hold a row still,
// forget a topic, and take the last change back. Each one writes an inverse into the journal
// before it touches anything, so undo is a mechanical replay rather than a guess.

const journal = require('./journal.cjs');

const FORGET_TOPIC_MIN = 1;

function touches(text, topic) {
    return String(text || '').indexOf(topic) >= 0;
}

/**
 * Drops the sentences that mention the topic from a paragraph. A digest is one blob of prose, and
 * deleting the whole of it because one clause mentions a name loses the rest of the story; the
 * clause goes and the paragraph stays.
 */
function stripSentences(text, topic) {
    const source = String(text || '');
    if (!source || source.indexOf(topic) < 0) return source;
    const parts = source.split(/(?<=[。！？；\n])/);
    const kept = parts.filter(function (part) { return part.indexOf(topic) < 0; });
    return kept.join('').trim();
}

/** Holds rows still: a pinned row is never retired by a pass and never trimmed away. */
function setPinned(memory, ids, pinned) {
    const wanted = new Set(Array.isArray(ids) ? ids : []);
    if (!wanted.size) return { memory: memory, changed: 0 };
    let changed = 0;
    const entries = (memory.entries || []).map(function (entry) {
        if (!wanted.has(entry.id)) return entry;
        const copy = Object.assign({}, entry);
        if (pinned) {
            if (copy.pinned === true) return entry;
            copy.pinned = true;
        } else {
            if (copy.pinned !== true) return entry;
            delete copy.pinned;
        }
        changed += 1;
        return copy;
    });
    if (!changed) return { memory: memory, changed: 0 };
    const next = Object.assign({}, memory, { entries: entries });
    return {
        memory: journal.record(next, {
            action: 'pin',
            summary: pinned ? '固定了 ' + changed + ' 条记忆' : '取消了 ' + changed + ' 条记忆的固定',
            payload: { ids: Array.from(wanted), before: !pinned, changed: changed },
        }),
        changed: changed,
    };
}

/**
 * Forgets a topic: every row that names it goes, and the topic joins a list the pass checks before
 * it writes anything new. Without that list the next slice mentioning the same name would put the
 * rows straight back, and "forget" would only last until the next pass.
 */
/**
 * Reclassifies one row: a hanging question the reader considers settled, or the reverse.
 *
 * The pass decides this from a slice it reads once, and a reader looking at the row knows better.
 * Settling is the correction that matters: an open row goes into the prompt as something still
 * pending, so a thread the story already resolved keeps asking to be resolved again.
 */
function setKind(memory, ids, kind) {
    const wanted = kind === 'open' ? 'open' : 'fact';
    const wantedIds = new Set((Array.isArray(ids) ? ids : [ids]).map(String));
    let changed = 0;
    const entries = (memory.entries || []).map(function (entry) {
        if (!entry || !wantedIds.has(String(entry.id))) return entry;
        if (entry.kind === wanted) return entry;
        changed += 1;
        const next = { kind: wanted, updatedAt: Date.now() };
        // A row the reader just corrected is one they were reading: leaving it at salience 1 would
        // drop it behind the page's detail fold the moment they settled it.
        if (wanted === 'fact' && Number(entry.salience || 1) < 2) next.salience = 2;
        return Object.assign({}, entry, next);
    });
    return { changed: changed, memory: Object.assign({}, memory, { entries: entries }) };
}

function forgetTopic(memory, rawTopic) {
    const topic = String(rawTopic || '').trim();
    if (topic.length < FORGET_TOPIC_MIN) {
        return { memory: memory, removed: null, reason: 'topic_required' };
    }
    const payload = { topic: topic, entries: [], attributes: [], events: [], scenes: [], texts: [] };

    const keptEntries = [];
    (memory.entries || []).forEach(function (entry, index) {
        const tags = Array.isArray(entry.tags) ? entry.tags : [];
        const hit = touches(entry.text, topic) || tags.some(function (tag) { return touches(tag, topic); });
        if (!hit) {
            keptEntries.push(entry);
            return;
        }
        payload.entries.push({ index: index, entry: entry });
    });

    const keptAttributes = [];
    (memory.attributes || []).forEach(function (row, index) {
        const hit = touches(row.subject, topic) || touches(row.value, topic);
        if (!hit) {
            keptAttributes.push(row);
            return;
        }
        payload.attributes.push({ index: index, row: row });
    });

    const keptEvents = [];
    (memory.events || []).forEach(function (event, index) {
        const who = Array.isArray(event.who) ? event.who : [];
        const hit = touches(event.text, topic) || touches(event.cause, topic) ||
            touches(event.effect, topic) || who.some(function (name) { return touches(name, topic); });
        if (!hit) {
            keptEvents.push(event);
            return;
        }
        payload.events.push({ index: index, event: event });
    });

    const keptScenes = (memory.scenes || []).map(function (scene, index) {
        const drop = function (names) {
            return (Array.isArray(names) ? names : []).filter(function (name) { return !touches(name, topic); });
        };
        // Only the fields the row actually has are compared and rewritten: writing an empty
        // `quote` onto every scene that never carried one would mark the whole list as changed and
        // fill the undo log with edits nobody made.
        const before = {
            present: (scene.present || []).slice(),
            entered: (scene.entered || []).slice(),
            left: (scene.left || []).slice(),
            summary: String(scene.summary || ''),
            event: String(scene.event || ''),
            quote: String(scene.quote || ''),
        };
        const after = {
            present: drop(before.present),
            entered: drop(before.entered),
            left: drop(before.left),
            summary: stripSentences(before.summary, topic),
            event: stripSentences(before.event, topic),
            quote: stripSentences(before.quote, topic),
        };
        // Compared as text: the three lists are new arrays on both sides, so comparing them by
        // identity would call every scene edited and log an undo step for a forget that matched
        // nothing.
        if (JSON.stringify(after) === JSON.stringify(before)) return scene;
        payload.scenes.push({ index: index, scene: scene });
        const next = Object.assign({}, scene, { present: after.present });
        if (Array.isArray(scene.entered)) next.entered = after.entered;
        if (Array.isArray(scene.left)) next.left = after.left;
        if (typeof scene.summary === 'string') next.summary = after.summary;
        if (typeof scene.event === 'string') next.event = after.event;
        if (typeof scene.quote === 'string') next.quote = after.quote;
        return next;
    });

    // Each record keeps what it replaced *and* what it left, so undo can tell "still the text I
    // removed from" from "a later pass wrote this". Restoring blind would overwrite the newer one.
    const digest = stripSentences(memory.digest, topic);
    if (digest !== (memory.digest || '')) {
        payload.texts.push({ field: 'digest', before: memory.digest, after: digest });
    }
    const summaries = (memory.summaries || []).map(function (row, index) {
        const text = stripSentences(row.text, topic);
        if (text === row.text) return row;
        payload.texts.push({ field: 'summary', index: index, before: row.text, after: text });
        return Object.assign({}, row, { text: text });
    });
    const arcs = (memory.arcs || []).map(function (row, index) {
        const text = stripSentences(row.text, topic);
        if (text === row.text) return row;
        payload.texts.push({ field: 'arc', index: index, before: row.text, after: text });
        return Object.assign({}, row, { text: text });
    });

    const removed = {
        topic: topic,
        entries: payload.entries.length,
        attributes: payload.attributes.length,
        events: payload.events.length,
        scenes: payload.scenes.length,
        texts: payload.texts.length,
    };
    if (!removed.entries && !removed.attributes && !removed.events && !removed.scenes && !removed.texts) {
        return { memory: memory, removed: removed, reason: 'nothing_matched' };
    }

    const forgotten = (memory.forgotten || []).filter(function (row) { return row && row.topic !== topic; });
    forgotten.push({ topic: topic, at: Date.now() });

    const next = Object.assign({}, memory, {
        entries: keptEntries,
        attributes: keptAttributes,
        events: keptEvents,
        scenes: keptScenes,
        digest: digest,
        summaries: summaries,
        arcs: arcs,
        forgotten: forgotten,
    });
    return {
        memory: journal.record(next, {
            action: 'forget',
            summary: '忘掉「' + topic + '」：' + removed.entries + ' 条记忆、' +
                removed.attributes + ' 条属性、' + removed.events + ' 段转折',
            payload: payload,
        }),
        removed: removed,
    };
}

/** Whether a row the pass just wrote names something the reader asked to forget. */
function isForgotten(memory, text) {
    const list_ = memory && Array.isArray(memory.forgotten) ? memory.forgotten : [];
    if (!list_.length) return false;
    const source = String(text || '');
    return list_.some(function (row) { return row && row.topic && source.indexOf(row.topic) >= 0; });
}

module.exports = {
    setKind: setKind,
    setPinned: setPinned,
    forgetTopic: forgetTopic,
    isForgotten: isForgotten,
    stripSentences: stripSentences,
};
