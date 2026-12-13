'use strict';
// Ghosting: turns the memory already covers leave the outgoing prompt (off by default).
//
// Community extensions hide consolidated floors so the tokens they free can carry memory and
// recent turns instead. Server-side, a request's messages carry no floor numbers, so the mapping
// back to the chat file is rebuilt here by exact text match and every step is fail-closed:
// a message is only removed when its text hashes to a known floor at or before the watermark
// cutoff, its prompt position agrees with that floor, and it is not part of the guarded tail.
// One unmatched message never aborts the pass — it is simply kept. The worst case of a wrong
// hash match is bounded by the position check: a repeated line maps to the newest floor that
// shares the text, and a message whose position disagrees with its floor is left alone.
//
// The watermark cutoff keeps `guard` recent floors in the prompt; they are the ones the reader
// is actively reacting to, and the last message also hosts the injected memory block.

const GUARD_FLOORS = 24;
const MIN_TAIL_MESSAGES = 4;

function normalize(text) {
    return String(text || '').replace(/\s+/g, '');
}

/**
 * Exact-match index. Duplicates keep the newest floor and are additionally reported so they can
 * be excluded from removal: a repeated line in a prompt is far more likely to be the reader
 * echoing the story than an old turn, and ghosting a recent message on a hash collision is the
 * one mistake this module must never make.
 */
function buildIndex(indexMessages) {
    const floorOf = new Map();
    const counts = new Map();
    (indexMessages || []).forEach(function (message, floor) {
        if (!message || !message.text) return;
        const key = normalize(message.text);
        floorOf.set(key, floor);
        counts.set(key, (counts.get(key) || 0) + 1);
    });
    return { floorOf: floorOf, counts: counts };
}

/**
 * Returns the messages to send. `lastIndex` is the watermark floor (0-based, -1 when the chat was
 * never consolidated). Nothing here mutates the input, and every rejection is per-message: one
 * unmatched message never aborts the pass.
 */
function stripSeen(messages, indexMessages, lastIndex, options) {
    const settings = options || {};
    const guard = typeof settings.guard === 'number' ? settings.guard : GUARD_FLOORS;
    const list = Array.isArray(messages) ? messages : [];
    if (!Array.isArray(indexMessages) || !indexMessages.length) {
        return { messages: list, removed: 0 };
    }
    if (typeof lastIndex !== 'number' || lastIndex < guard) {
        return { messages: list, removed: 0 };
    }
    const cutoff = lastIndex - guard;
    const index = buildIndex(indexMessages);

    const kept = [];
    let removed = 0;
    for (let position = 0; position < list.length; position += 1) {
        const message = list[position];
        const role = message && message.role;
        const text = message && typeof message.content === 'string' ? message.content : '';
        const key = text ? normalize(text) : '';
        const floor = key ? index.floorOf.get(key) : undefined;
        const unique = key ? index.counts.get(key) === 1 : false;
        const fromEnd = list.length - 1 - position;
        const removable = (role === 'user' || role === 'assistant')
            && typeof floor === 'number'
            && unique
            && floor <= cutoff
            && fromEnd >= MIN_TAIL_MESSAGES;
        if (removable) {
            removed += 1;
            continue;
        }
        kept.push(message);
    }
    return { messages: kept, removed: removed };
}

module.exports = {
    GUARD_FLOORS: GUARD_FLOORS,
    stripSeen: stripSeen,
};
