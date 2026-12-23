'use strict';
// State units: what is true *now* in a chat, with supersession.
//
// A summary says how the story got here and retrieval says which turn said what; neither answers
// "who is in the room right now, who holds the key, what was promised and whether it still
// stands". Those are slot questions: a slot holds one current value, a new value closes the old
// one instead of deleting it, and the closed unit keeps the floor range it was true for. This
// mirrors what the deleted SQLite engine did with fact versioning and what StateMemBench
// (arXiv:2608.19652) identified as the capability retrieval-optimised memories lack: without
// supersession the prompt accumulates contradictory assertions and the model anchors on the
// loudest stale one.
//
// Two channels write here, both model-driven: the offline consolidation pass returns a state
// object with each summary, and the reaction layer reads the same slots out of the model's own
// reply right after each generation. Validation is charset-and-length based on purpose: the
// writers are models, a wrong slot is worse than a missing one, but a name roster strict enough
// to reject first contact with a new cast would starve the store.

const fs = require('node:fs');
const path = require('node:path');

const SCHEMA = 2;
const MAX_UNITS = 500;
const FIELD_MAX = 24;
const NAME_MAX = 8;
const ITEM_NAME_MAX = 12;
const OUTFIT_MAX = 12;
const PROMISE_MAX = 60;
const WHEN_MAX = 16;
const RELATION_MAX_LABEL = 24;
const STATUS_MAX = 30;
const PRESENT_MAX = 8;
const ITEM_MAX = 12;
const WEAR_MAX = 8;
const PROMISE_MAX_SLOTS = 10;
const RELATION_MAX = 10;
const PERSON_MAX = 12;

function unitsPath(dataDir, chat) {
    // One definition, in the module that owns every per-chat path.
    return require('./store.cjs').unitsPath(dataDir, chat.key);
}

function readJson(file) {
    try {
        const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!stored || !Array.isArray(stored.units)) return null;
        return { schema: SCHEMA, units: stored.units };
    } catch (error) {
        return null;
    }
}

function readUnits(dataDir, chat) {
    return readJson(unitsPath(dataDir, chat)) || { schema: SCHEMA, units: [] };
}

/** Atomic like the other stores: a killed writer leaves the old file, never half of one. */
function writeUnits(dataDir, chat, units) {
    const file = unitsPath(dataDir, chat);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const kept = units.slice(-MAX_UNITS);
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ schema: SCHEMA, units: kept }, null, 2));
    fs.renameSync(tmp, file);
    return kept;
}

// Where a clipped phrase may be cut. The writers are models, and a hard cut left real slots ending
// mid-phrase, which reads as a different fact than the one the model sent. A punctuation mark or an
// unclosed quote is the point the sentence itself would have stopped at.
const CLIP_BREAKS = new Set('、，。；：！？,;:!?…·—'.split(''));
const CLIP_QUOTES = new Set('“”‘’「」『』（）()《》【】'.split(''));

function cleanText(value, limit) {
    const text = String(value === undefined || value === null ? '' : value)
        .replace(/[<>]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (text.length <= limit) return text;
    let cut = -1;
    const reach = Math.min(text.length, limit + 1);
    for (let index = 0; index < reach; index += 1) {
        const ch = text[index];
        if (CLIP_BREAKS.has(ch) || CLIP_QUOTES.has(ch) || ch === ' ') cut = index;
    }
    // A boundary near the start would throw away most of the value; a hard cut is the lesser loss.
    const floor = Math.max(4, Math.floor(limit / 3));
    const head = cut >= floor ? text.slice(0, cut) : text.slice(0, limit);
    return closeOpenPairs(head);
}

const CLIP_TAIL = /[\s、，。；：,;:!?…·—“”‘’「」『』（）()《》【】]+$/u;
const PAIRS = [['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』'], ['（', '）'], ['(', ')'], ['《', '》'], ['【', '】']];

/**
 * Cuts back to before an opening quote or bracket that the clip left unclosed. The trailing strip
 * alone removed the closing half of a pair and left the opening half dangling, which reads as a
 * different fact to the model just as a mid-phrase cut does.
 */
function closeOpenPairs(text) {
    let out = text.replace(CLIP_TAIL, '');
    for (const pair of PAIRS) {
        let depth = 0;
        let lastOpen = -1;
        for (let index = 0; index < out.length; index += 1) {
            if (out[index] === pair[0]) {
                depth += 1;
                lastOpen = index;
            } else if (out[index] === pair[1]) {
                depth = Math.max(depth - 1, 0);
            }
        }
        if (depth > 0 && lastOpen >= 0) out = out.slice(0, lastOpen).replace(CLIP_TAIL, '');
    }
    return out;
}

function cleanName(value) {
    // A name is atomic: one that arrives too long is a phrase the model mislabeled, and
    // truncating it would invent a person the story never named.
    const text = cleanText(value, NAME_MAX * 4);
    if (!text || text.length > NAME_MAX) return '';
    if (!/^[\u4e00-\u9fffA-Za-z0-9]{1,}$/.test(text)) return '';
    return text;
}

function stable(value) {
    return JSON.stringify(value);
}

/**
 * Turns a model-shaped state object into slot key/value pairs. Anything that fails its field
 * gate is dropped, not repaired: a half-garbage object contributes its good slots and the rest
 * is ignored.
 */
function patchToSlots(raw) {
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const slots = [];
    const push = function (key, value, close) {
        slots.push(close ? { key: key, value: value, close: true } : { key: key, value: value });
    };
    // Omission means "this did not change"; an explicit empty is the writer saying there is
    // nothing left. Without the distinction a scene where everybody walked out could only ever be
    // expressed by not mentioning the cast — and the old cast stayed on stage for good.
    const closeIfEmpty = function (key, value) {
        if (Array.isArray(value) && value.length === 0) push(key, [], true);
    };
    const closeIfNull = function (key, value) {
        if (value === null) push(key, null, true);
    };
    const closed = function (row) {
        return Boolean(row) && typeof row === 'object' && (row.left === true || row.done === true);
    };

    closeIfNull('location', source.location);
    const location = cleanText(source.location, FIELD_MAX);
    if (location) push('location', location);
    closeIfNull('time', source.time);
    const time = cleanText(source.time, FIELD_MAX);
    if (time) push('time', time);
    closeIfEmpty('present', source.present);

    if (Array.isArray(source.present)) {
        const seen = new Set();
        const names = [];
        for (const entry of source.present) {
            const name = typeof entry === 'object' && entry ? cleanName(entry.name) : cleanName(entry);
            if (name && !seen.has(name)) {
                seen.add(name);
                names.push(name);
            }
            if (names.length >= PRESENT_MAX) break;
        }
        if (names.length) push('present', names);
    }

    // One slot per person: the relation to the reader and their state right now. A scene
    // inventory answers what is on the table; only this slot answers who these people are to
    // each other, which is the question roleplay keeps asking.
    if (Array.isArray(source.people)) {
        let count = 0;
        closeIfEmpty('person', source.people);
        for (const row of source.people) {
            if (!row || typeof row !== 'object') continue;
            const name = cleanName(row.name);
            if (!name) continue;
            // A person who left the story: their slot closes instead of going on saying what they
            // are to the reader. `relation`/`status` may be absent on that row.
            if (closed(row)) { push('person:' + name, null, true); continue; }
            const relation = cleanText(row.relation, RELATION_MAX_LABEL);
            const status = cleanText(row.status, STATUS_MAX);
            if (!relation && !status) continue;
            push('person:' + name, { relation: relation, status: status });
            count += 1;
            if (count >= PERSON_MAX) break;
        }
    }

    if (Array.isArray(source.items)) {
        let count = 0;
        closeIfEmpty('item', source.items);
        for (const item of source.items) {
            if (!item || typeof item !== 'object') continue;
            const name = cleanText(item.name, ITEM_NAME_MAX);
            if (!name) continue;
            // Gone from the story (spent, lost, handed over for good): the slot closes.
            if (closed(item)) { push('item:' + name, null, true); continue; }
            push('item:' + name, { holder: cleanName(item.holder) });
            count += 1;
            if (count >= ITEM_MAX) break;
        }
    }

    if (Array.isArray(source.wear)) {
        let count = 0;
        closeIfEmpty('wear', source.wear);
        for (const row of source.wear) {
            if (!row || typeof row !== 'object') continue;
            const who = cleanName(row.who);
            if (closed(row)) {
                const leaving = cleanName(row.who);
                if (leaving) push('wear:' + leaving, null, true);
                continue;
            }
            const outfit = cleanText(row.outfit, OUTFIT_MAX);
            if (!who || !outfit) continue;
            push('wear:' + who, outfit);
            count += 1;
            if (count >= WEAR_MAX) break;
        }
    }

    if (Array.isArray(source.promises)) {
        let count = 0;
        closeIfEmpty('promise', source.promises);
        for (const row of source.promises) {
            if (!row || typeof row !== 'object') continue;
            const text = cleanText(row.text, PROMISE_MAX);
            if (!text) continue;
            // Kept, broken, or given up on: the promise stops being outstanding. The text is what
            // names which slot, so it has to be the same wording the pass wrote.
            if (row.done === true) { push('promise:' + stable(text), null, true); continue; }
            const when = cleanText(row.when, WHEN_MAX);
            const value = when ? { text: text, when: when } : { text: text };
            push('promise:' + stable(value.text), value);
            count += 1;
            if (count >= PROMISE_MAX_SLOTS) break;
        }
    }

    if (Array.isArray(source.relations)) {
        let count = 0;
        closeIfEmpty('relation', source.relations);
        for (const row of source.relations) {
            if (!row || typeof row !== 'object') continue;
            const a = cleanName(row.a);
            const b = cleanName(row.b);
            if (closed(row) && a && b) { push('relation:' + a + '>' + b, null, true); continue; }
            const label = cleanText(row.label, RELATION_MAX_LABEL);
            if (!a || !b || a === b || !label) continue;
            push('relation:' + a + '>' + b, label);
            count += 1;
            if (count >= RELATION_MAX) break;
        }
    }
    return slots;
}

/**
 * The four things a second writer can say about a slot the store already holds. Same value is
 * support (evidence, not a new row). More detail on the same value is a refine: the fact became
 * true earlier, only the telling got fuller. A later floor with a different value supersedes. A
 * different value at or behind the floor the current one started is a branch conflict: two
 * versions of the same scene, which is what swiping and regeneration actually produce.
 */
function refines(previous, next) {
    if (typeof previous === 'string' && typeof next === 'string') {
        return next.length > previous.length && next.startsWith(previous);
    }
    // A list is not a phrase: somebody arriving in the scene is a change of scene, not more detail
    // on the previous cast.
    if (Array.isArray(previous) || Array.isArray(next)) return false;
    if (previous && next && typeof previous === 'object' && typeof next === 'object') {
        let added = false;
        for (const key of Object.keys(previous)) {
            const before = String(previous[key] === undefined ? '' : previous[key]).trim();
            const after = String(next[key] === undefined ? '' : next[key]).trim();
            if (!before || !after) continue;
            if (after.indexOf(before) < 0) return false;
            if (after.length > before.length) added = true;
        }
        return added;
    }
    return false;
}

function newUnit(key, value, floor, source, conflict) {
    const unit = {
        key: key,
        value: value,
        from: floor,
        to: null,
        seen: floor,
        support: 1,
        at: Date.now(),
        source: source,
    };
    if (conflict) unit.conflict = true;
    return unit;
}

/**
 * Applies slot values as of `from`. An unchanged slot adds nothing (the reaction layer runs
 * every generation and would otherwise grow the file by a unit per turn) but records the floor it
 * was last confirmed at; a changed slot closes the active unit at the floor before the new one and
 * opens a replacement.
 */
/** A close names either one slot (`location`, `promise:<text>`) or a whole family (`person`). */
const CLOSE_PREFIX = {
    person: 'person:',
    item: 'item:',
    wear: 'wear:',
    promise: 'promise:',
    relation: 'relation:',
};

/**
 * Closes the live slots a "nothing left" value refers to, at the floor before this one.
 *
 * Closing keeps the history the page shows and takes the value out of what the model is told. A
 * slot that never closes is worse than a missing one: the prompt goes on asserting a cast and a
 * location that the story left behind, and the model anchors on the loudest stale line.
 */
function closeSlots(list, key, floor) {
    const prefix = CLOSE_PREFIX[key] || '';
    for (const unit of list) {
        if (unit.to !== null) continue;
        if (unit.key !== key && !(prefix && unit.key.indexOf(prefix) === 0)) continue;
        unit.to = Math.max(floor - 1, unit.from - 1);
        unit.seen = floor;
    }
}

function applyPatch(units, patch, from, source) {
    const floor = typeof from === 'number' && from >= 0 ? Math.floor(from) : 0;
    const list = Array.isArray(units) ? units.slice() : [];
    const origin = source === 'reaction' || source === 'rule' ? source : 'consolidation';
    for (const slot of patchToSlots(patch)) {
        if (slot.close) {
            closeSlots(list, slot.key, floor);
            continue;
        }
        let active = null;
        for (let index = list.length - 1; index >= 0; index -= 1) {
            const unit = list[index];
            if (unit.key === slot.key && unit.to === null) {
                active = unit;
                break;
            }
        }
        if (!active) {
            list.push(newUnit(slot.key, slot.value, floor, origin, false));
            continue;
        }
        if (stable(active.value) === stable(slot.value)) {
            active.seen = floor;
            active.support = (typeof active.support === 'number' ? active.support : 1) + 1;
            continue;
        }
        if (refines(active.value, slot.value)) {
            // Keeping `from` keeps the floor the fact became true at; closing and reopening here
            // would claim the relation or trait only just started existing.
            active.value = slot.value;
            active.seen = floor;
            active.refined = (typeof active.refined === 'number' ? active.refined : 0) + 1;
            active.at = Date.now();
            continue;
        }
        if (floor <= active.from) {
            // Both branches stay open. The prompt renders the newer one; the page flags the
            // disagreement instead of pretending one writer won.
            active.conflict = true;
            const rival = newUnit(slot.key, slot.value, floor, origin, true);
            rival.seen = floor;
            list.push(rival);
            continue;
        }
        active.to = Math.max(floor - 1, active.from - 1);
        active.seen = floor;
        list.push(newUnit(slot.key, slot.value, floor, origin, false));
    }
    return list;
}

/**
 * The active slots with their provenance. `activeView` answers "what is true now" for the prompt;
 * the page additionally needs to say since which floor a value has been true and when it was last
 * confirmed, which is the one question a reader asks when a stored value looks wrong.
 */
function activeSlots(units) {
    const list = Array.isArray(units) ? units : [];
    const active = new Map();
    for (const unit of list) {
        if (unit.to !== null) continue;
        const previous = active.get(unit.key);
        if (!previous || unit.from >= previous.from) active.set(unit.key, unit);
    }
    return Array.from(active.values())
        .map(function (unit) {
            return {
                key: unit.key,
                value: unit.value,
                from: typeof unit.from === 'number' ? unit.from : -1,
                to: unit.to === null ? -1 : unit.to,
                seen: typeof unit.seen === 'number' ? unit.seen : (typeof unit.from === 'number' ? unit.from : -1),
                support: typeof unit.support === 'number' ? unit.support : 1,
                refined: typeof unit.refined === 'number' ? unit.refined : 0,
                conflict: unit.conflict === true,
                source: unit.source === 'reaction' || unit.source === 'rule' ? unit.source : 'consolidation',
            };
        })
        .sort(function (a, b) { return a.key < b.key ? -1 : 1; });
}

/**
 * Units after a chat edit behind the watermark. The floors the reaction layer wrote describe
 * messages that no longer exist there, so a unit that started at or after the edit goes, and a
 * unit the edit closed opens again: the value it replaced is what holds once more. Without this a
 * swipe left the state asserting a scene the chat no longer contains.
 */
function pruneUnits(units, floor) {
    const limit = typeof floor === 'number' && floor >= 0 ? Math.floor(floor) : 0;
    const kept = [];
    for (const unit of Array.isArray(units) ? units : []) {
        if (!unit || typeof unit.key !== 'string') continue;
        if (typeof unit.from === 'number' && unit.from > limit) continue;
        const next = Object.assign({}, unit);
        if (typeof next.to === 'number' && next.to >= limit) next.to = null;
        kept.push(next);
    }
    return kept;
}

/** Whether a slot's key or value names something the reader asked to forget. */
function mentions(unit, needle) {
    if (String(unit.key || '').indexOf(needle) >= 0) return true;
    const value = unit.value;
    if (typeof value === 'string') return value.indexOf(needle) >= 0;
    if (value && typeof value === 'object') {
        return Object.keys(value).some(function (field) {
            return String(value[field] == null ? '' : value[field]).indexOf(needle) >= 0;
        });
    }
    return false;
}

/**
 * Closes every live slot that names a topic the reader asked to forget.
 *
 * Closing rather than deleting keeps the floors the value held, so the page can still say when it
 * was true, while taking it out of everything that is rendered — which is what was asked for. A
 * forget that skipped this left the digest clean and the slot still saying the name: "who is in
 * the room" kept answering with someone the reader had just removed.
 */
function forgetUnits(units, rawTopic) {
    const needle = String(rawTopic || '').trim();
    const list = Array.isArray(units) ? units.map(function (unit) { return Object.assign({}, unit); }) : [];
    if (!needle) return { units: list, changed: 0 };
    const close = function (unit) {
        const seen = typeof unit.seen === 'number' ? unit.seen : unit.from;
        unit.to = Math.max(typeof seen === 'number' ? seen : 0, typeof unit.from === 'number' ? unit.from : 0);
    };
    let changed = 0;
    for (const unit of list) {
        if (unit.to !== null) continue;
        // The cast is a list, not a value: one person leaving is not the room emptying. The name
        // comes off the list and the slot stays open; only an empty list closes it.
        if (unit.key === 'present' && Array.isArray(unit.value)) {
            const kept = unit.value.filter(function (name) { return String(name).indexOf(needle) < 0; });
            if (kept.length === unit.value.length) continue;
            changed += 1;
            if (kept.length) unit.value = kept;
            else close(unit);
            continue;
        }
        if (!mentions(unit, needle)) continue;
        close(unit);
        changed += 1;
    }
    return { units: list, changed: changed };
}

/**
 * Applies a patch to the chat's slot file and writes only when its content actually moved.
 *
 * The list length cannot decide that: a refined value, a support count and a closed slot all leave
 * it the same, so a length check drops every one of those writes. Reading the file back and
 * diffing is what keeps a rewrite proportional to what changed rather than to what was asserted.
 */
function applyAndStore(dataDir, chat, patch, floor, source) {
    const units = readUnits(dataDir, chat).units;
    const before = JSON.stringify(units);
    const next = applyPatch(units, patch, floor, source);
    if (JSON.stringify(next) === before) return { wrote: false, added: 0 };
    writeUnits(dataDir, chat, next);
    return { wrote: true, added: next.length - units.length };
}

/** The active value of every slot that has one; closed units are history, not state. */
function activeView(units) {
    const list = Array.isArray(units) ? units : [];
    const active = new Map();
    for (const unit of list) {
        if (unit.to !== null) continue;
        const previous = active.get(unit.key);
        if (!previous || unit.from >= previous.from) active.set(unit.key, unit);
    }
    const view = { location: '', time: '', present: [], people: [], items: [], wear: [], promises: [], relations: [] };
    for (const [key, unit] of active) {
        if (key === 'location') view.location = unit.value;
        else if (key === 'time') view.time = unit.value;
        else if (key === 'present') view.present = unit.value;
        else if (key.startsWith('person:')) {
            view.people.push({
                name: key.slice(7),
                relation: unit.value.relation || '',
                status: unit.value.status || '',
            });
        }
        else if (key.startsWith('item:')) view.items.push({ name: key.slice(5), holder: unit.value.holder || '' });
        else if (key.startsWith('wear:')) view.wear.push({ who: key.slice(5), outfit: unit.value });
        else if (key.startsWith('promise:')) view.promises.push({ text: unit.value.text, when: unit.value.when || '' });
        else if (key.startsWith('relation:')) {
            const parts = key.slice(9).split('>');
            view.relations.push({ a: parts[0], b: parts[1], label: unit.value });
        }
    }
    view.people.sort(function (a, b) { return a.name < b.name ? -1 : 1; });
    view.items.sort(function (a, b) { return a.name < b.name ? -1 : 1; });
    view.wear.sort(function (a, b) { return a.who < b.who ? -1 : 1; });
    return view;
}

function isEmptyView(view) {
    return !view || (!view.location && !view.time && view.present.length === 0
        && view.people.length === 0 && view.items.length === 0 && view.wear.length === 0
        && view.promises.length === 0 && view.relations.length === 0);
}

/**
 * The block the model sees, people first.
 *
 * Order is the statement of priority: who is here and who they are to the reader, then the
 * place, then what is being carried or promised. Wardrobe is stored but not rendered — it was
 * the loudest line in real data and the least useful one, and every line it took came out of
 * somebody's history.
 */
function renderView(view, budgetChars, traits, atFloor) {
    if (isEmptyView(view)) return '';
    const budget = typeof budgetChars === 'number' && budgetChars > 0 ? budgetChars : 420;
    // atFloor is the last message these slots cover; printing it lets the block carry its own age.
    const anchor = typeof atFloor === 'number' && atFloor > 0 ? '（截至第 ' + atFloor + ' 条）' : '';
    const lines = ['最近一次记录的状态' + anchor + '；最新对话中的变化优先。'];
    for (const person of view.people) {
        const trait = traits && typeof traits.get === 'function' ? traits.get(person.name) : '';
        const facts = [person.relation, person.status, trait].filter(Boolean).join('；');
        lines.push('人物：' + person.name + (facts ? '——' + facts : ''));
    }
    const place = [view.location ? '地点：' + view.location : '', view.time ? '时间：' + view.time : '']
        .filter(Boolean).join('，');
    if (place) lines.push(place);
    if (view.present.length) lines.push('在场：' + view.present.join('、'));
    // Continuity props are cheap to carry and easy to flood: the last real scene listed five
    // cups and cards while nobody's history got a line. Cap them and put promises first.
    const promises = view.promises.slice(-3);
    if (promises.length) {
        lines.push('约定：' + promises.map(function (row) {
            return row.text + (row.when ? '（' + row.when + '）' : '');
        }).join('；'));
    }
    const items = view.items.slice(0, 6);
    if (items.length) {
        lines.push('物品：' + items.map(function (item) {
            return item.name + (item.holder ? '（在' + item.holder + '身上）' : '');
        }).join('、'));
    }
    const relations = view.relations.slice(-3);
    if (relations.length) {
        // Read from the first side, the way the row is stored: one sentence says who the label
        // describes, while a pair of names joined by "and" can be read backwards.
        lines.push('关系：' + relations.map(function (row) {
            return row.a + '是' + row.b + '的' + row.label;
        }).join('；'));
    }
    const kept = [];
    let used = 0;
    for (const line of lines) {
        if (used + line.length + 1 > budget) continue;
        kept.push(line);
        used += line.length + 1;
    }
    if (!kept.length) return '';
    return '<memory-state>\n' + kept.join('\n') + '\n</memory-state>';
}

module.exports = {
    forgetUnits: forgetUnits,
    applyAndStore: applyAndStore,
    SCHEMA: SCHEMA,
    MAX_UNITS: MAX_UNITS,
    unitsPath: unitsPath,
    readUnits: readUnits,
    writeUnits: writeUnits,
    patchToSlots: patchToSlots,
    applyPatch: applyPatch,
    pruneUnits: pruneUnits,
    activeView: activeView,
    activeSlots: activeSlots,
    isEmptyView: isEmptyView,
    renderView: renderView,
};
