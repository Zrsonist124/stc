'use strict';
// Every change made to a chat's memory by hand, kept as the inverse of what it did.
//
// A pass writes memory; a reader edits it. Before this file the only edits a reader could make
// were "delete one row" and "clear the whole chat", and both were final. Pin, forget and undo are
// the three that a reader actually asks for, and undo is the one that makes the other two safe to
// press. The log lives inside the memory file so it travels with the memory and survives a
// reinstall; it is capped, because an edit nobody undid within forty changes is history.

const MAX_JOURNAL = 40;

function list(memory) {
    return memory && Array.isArray(memory.journal) ? memory.journal.slice() : [];
}

/** Appends one inverse operation and drops the oldest past the cap. */
function record(memory, row) {
    const journal = list(memory);
    // Stamped with the archive it was made against. A rebuild re-reads floors from a changed
    // transcript, so an inverse recorded before it describes rows that may no longer exist;
    // undo compares this against the current generation instead of trusting the record blind.
    journal.push(Object.assign({ at: Date.now(), epoch: memory.epoch || 0 }, row));
    while (journal.length > MAX_JOURNAL) journal.shift();
    return Object.assign({}, memory, { journal: journal });
}

/** Newest first, for the page. */
function recent(memory, limit) {
    return list(memory).reverse().slice(0, limit || 8);
}

/**
 * Puts an item back where it was. The index is what the removal recorded; if another edit moved
 * things around, the item still lands inside the list rather than being dropped, because losing
 * it silently is worse than a row appearing one place off.
 */
function reinsert(list_, item, index, same) {
    const found = list_.findIndex(function (row) { return same(row, item); });
    if (found >= 0) return found;
    const at = Math.min(Math.max(typeof index === 'number' ? index : list_.length, 0), list_.length);
    list_.splice(at, 0, item);
    return at;
}

function sameEntry(a, b) {
    return a && b && (a.id === b.id || a.text === b.text);
}

function sameAttribute(a, b) {
    return a && b && a.subject === b.subject && a.predicate === b.predicate && a.from === b.from;
}

function sameEvent(a, b) {
    return a && b && (a.id === b.id || a.text === b.text);
}

function sameScene(a, b) {
    return a && b && a.from === b.from && a.to === b.to;
}

/**
 * Undoes the last change. Returns the memory whether or not there was one, plus the row that was
 * undone so the caller can say what happened instead of guessing.
 */
function undo(memory) {
    const journal = list(memory);
    if (!journal.length) return { memory: Object.assign({}, memory), undone: null };
    const row = journal.pop();
    const payload = row.payload || {};
    const next = Object.assign({}, memory, { journal: journal });
    // Recorded against an archive that has since been rebuilt or cleared: the rows it names may
    // describe text that is gone, and putting them back would invent a branch nobody read.
    if (typeof row.epoch === 'number' && row.epoch !== (memory.epoch || 0)) {
        return { memory: next, undone: null, stale: true };
    }

    if (row.action === 'pin') {
        const wanted = payload.before === true;
        next.entries = (next.entries || []).map(function (entry) {
            if ((payload.ids || []).indexOf(entry.id) < 0) return entry;
            const copy = Object.assign({}, entry);
            if (wanted) copy.pinned = true;
            else delete copy.pinned;
            return copy;
        });
        return { memory: next, undone: row };
    }

    if (row.action === 'retire') {
        next.entries = (next.entries || []).map(function (entry) {
            if ((payload.ids || []).indexOf(entry.id) < 0) return entry;
            const copy = Object.assign({}, entry);
            delete copy.retired;
            return copy;
        });
        return { memory: next, undone: row };
    }

    if (row.action === 'delete' || row.action === 'forget') {
        const entries = (next.entries || []).slice();
        // Ascending index, so the positions are restored in the order they were vacated.
        (payload.entries || []).slice()
            .sort(function (a, b) { return (a.index || 0) - (b.index || 0); })
            .forEach(function (item) { reinsert(entries, item.entry, item.index, sameEntry); });
        next.entries = entries;

        if (row.action === 'forget') {
            const attributes = (next.attributes || []).slice();
            (payload.attributes || [])
                .sort(function (a, b) { return (a.index || 0) - (b.index || 0); })
                .forEach(function (item) { reinsert(attributes, item.row, item.index, sameAttribute); });
            next.attributes = attributes;

            const events = (next.events || []).slice();
            (payload.events || [])
                .sort(function (a, b) { return (a.index || 0) - (b.index || 0); })
                .forEach(function (item) { reinsert(events, item.event, item.index, sameEvent); });
            next.events = events;

            const scenes = (next.scenes || []).slice();
            (payload.scenes || []).forEach(function (item) {
                const at = scenes.findIndex(function (scene) { return sameScene(scene, item.scene); });
                if (at >= 0) scenes[at] = item.scene;
                else scenes.push(item.scene);
            });
            next.scenes = scenes;

            // Restored only where the text being undone is still the text that is there. A pass
            // that ran after the forget rewrote the digest; putting the old one back would delete
            // that pass's summary of everything since.
            const unchanged = function (item, current) {
                return item.after === undefined || current === item.after;
            };
            (payload.texts || []).forEach(function (item) {
                if (item.field === 'digest' && unchanged(item, next.digest)) {
                    next.digest = item.before;
                }
                if (item.field === 'summary' && next.summaries && next.summaries[item.index]) {
                    const row = next.summaries[item.index];
                    if (!unchanged(item, row.text)) return;
                    next.summaries[item.index] = Object.assign({}, row, { text: item.before });
                }
                if (item.field === 'arc' && next.arcs && next.arcs[item.index]) {
                    const row = next.arcs[item.index];
                    if (!unchanged(item, row.text)) return;
                    next.arcs[item.index] = Object.assign({}, row, { text: item.before });
                }
            });

            if (payload.topic) {
                next.forgotten = (next.forgotten || []).filter(function (item) {
                    return item && item.topic !== payload.topic;
                });
            }
        }
        return { memory: next, undone: row };
    }

    // An unknown action still pops the row: leaving it on top would make undo press the same
    // nothing forever.
    return { memory: next, undone: row };
}

module.exports = {
    MAX_JOURNAL: MAX_JOURNAL,
    list: list,
    record: record,
    recent: recent,
    undo: undo,
};
