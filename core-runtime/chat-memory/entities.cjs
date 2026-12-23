'use strict';
// Who and what appears in this chat, assembled from rows that already exist: the state units (the
// cast on stage, the props), the scenes (who was where, per stretch), the attributes (one
// subject's current value) and the entry tags (who a fact is about).
//
// This is the cast page a memory database normally materialises, derived instead of stored: every
// input is already written by the pass or by the reaction layer, so the count is a read, not a
// second extraction and never a model call.

const NAME_MAX = 16;
const MAX_ENTITIES = 200;

// Rooms, grounds and landmarks. Deliberately not furniture parts: the edge of a bed is a prop
// the chat mentions, not a place it stands in, and treating one as a place is how furniture ends
// up in the cast list in the first place.
const PLACE_SUFFIX = /(房|屋|室|厅|院|街|店|铺|路|桥|河|岸|楼|城|镇|村|港|栈|廊|场|园|馆|塔|洞|谷|山|林|码头|渡口)$/;

function kindRank(kinds) {
    if (kinds.person) return 'person';
    if (kinds.place) return 'place';
    return 'item';
}

function build(input) {
    const source = input || {};
    const units = Array.isArray(source.units) ? source.units : [];
    const scenes = Array.isArray(source.scenes) ? source.scenes : [];
    const attributes = Array.isArray(source.attributes) ? source.attributes : [];
    const entries = Array.isArray(source.entries) ? source.entries : [];
    const map = new Map();

    function touch(name, kind, from) {
        const clean = String(name === undefined || name === null ? '' : name).trim();
        if (!clean || clean.length > NAME_MAX) return null;
        let row = map.get(clean);
        if (!row) {
            row = {
                name: clean,
                kinds: {},
                firstFrom: -1,
                lastFrom: -1,
                scenes: 0,
                facts: 0,
                mentions: 0,
                role: '',
                status: '',
                aliases: [],
            };
            map.set(clean, row);
        }
        row.kinds[kind] = (row.kinds[kind] || 0) + 1;
        if (typeof from === 'number' && from >= 0) {
            row.firstFrom = row.firstFrom < 0 ? from : Math.min(row.firstFrom, from);
            row.lastFrom = Math.max(row.lastFrom, from);
        }
        return row;
    }

    // Evidence for the attribute pass below: a subject is only a person when the chat already
    // treats it as one. Without this every attribute subject became a character, and a row about
    // a row about the edge of a bed put furniture in the cast list.
    const personNames = new Set();
    const placeNames = new Set();

    for (const unit of units) {
        if (!unit || unit.to !== null) continue;
        const key = String(unit.key || '');
        if (key.indexOf('person:') === 0) {
            const name = key.slice(7);
            personNames.add(name);
            const row = touch(name, 'person', unit.from);
            if (row && unit.value && typeof unit.value === 'object') {
                row.role = String(unit.value.relation || '') || row.role;
                row.status = String(unit.value.status || '') || row.status;
            }
        } else if (key.indexOf('item:') === 0) {
            touch(key.slice(5), 'item', unit.from);
        } else if (key === 'location' && typeof unit.value === 'string') {
            placeNames.add(unit.value);
            touch(unit.value, 'place', unit.from);
        } else if (key === 'present' && Array.isArray(unit.value)) {
            for (const name of unit.value) {
                if (typeof name === 'string' && name) personNames.add(name);
            }
        }
    }

    for (const scene of scenes) {
        if (!scene) continue;
        if (scene.location) {
            placeNames.add(scene.location);
            const row = touch(scene.location, 'place', scene.from);
            if (row) row.scenes += 1;
        }
        (Array.isArray(scene.present) ? scene.present : []).forEach(function (name) {
            if (name) personNames.add(name);
            const row = touch(name, 'person', scene.from);
            if (row) row.scenes += 1;
        });
    }

    // A tag repeated across entries is the chat naming the same thing again; it is weaker
    // evidence than a slot, so it only decides for subjects nothing else classified.
    const tagCounts = new Map();
    for (const entry of entries) {
        if (!entry || entry.retired === true) continue;
        for (const tag of Array.isArray(entry.tags) ? entry.tags : []) {
            const name = String(tag || '').trim();
            if (name) tagCounts.set(name, (tagCounts.get(name) || 0) + 1);
        }
    }

    for (const row of attributes) {
        if (!row) continue;
        const subject = String(row.subject || '');
        const kind = personNames.has(subject)
            ? 'person'
            : (placeNames.has(subject) || PLACE_SUFFIX.test(subject)
                ? 'place'
                : ((tagCounts.get(subject) || 0) >= 2 ? 'person' : 'item'));
        const entity = touch(subject, kind, row.from);
        if (entity) entity.facts += 1;
        if (entity && (row.predicate === '别名' || row.predicate === '昵称' || row.predicate === '称呼')) {
            const alias = String(row.value || '').trim();
            if (alias && entity.aliases.indexOf(alias) < 0) entity.aliases.push(alias);
        }
    }

    for (const entry of entries) {
        if (!entry || entry.retired === true) continue;
        (Array.isArray(entry.tags) ? entry.tags : []).forEach(function (tag) {
            const row = map.get(String(tag).trim());
            if (row) row.mentions += 1;
        });
    }

    return Array.from(map.values())
        .map(function (row) {
            return {
                name: row.name,
                kind: kindRank(row.kinds),
                role: row.role,
                status: row.status,
                aliases: row.aliases,
                scenes: row.scenes,
                facts: row.facts,
                mentions: row.mentions,
                firstFrom: row.firstFrom,
                lastFrom: row.lastFrom,
            };
        })
        .sort(function (a, b) {
            if (a.kind !== b.kind) {
                const order = { person: 0, place: 1, item: 2 };
                return order[a.kind] - order[b.kind];
            }
            return (b.scenes + b.facts) - (a.scenes + a.facts) || a.name.localeCompare(b.name);
        })
        .slice(0, MAX_ENTITIES);
}

module.exports = {
    build: build,
    MAX_ENTITIES: MAX_ENTITIES,
};
