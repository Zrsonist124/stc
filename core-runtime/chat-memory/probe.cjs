'use strict';
// A recall check that costs nothing: take a few turns from the chat, quote a run of characters
// from the middle of one, and ask the excerpt search where it came from. No model, no network,
// no archive writes — it measures the search the injected block actually uses.
//
// The sample is spread over the whole transcript rather than taken from the front, because the
// front is where a chat always looks well remembered: the first turns are the ones with the most
// repeated names.

const retrieval = require('./retrieval.cjs');

const SAMPLE = 20;
const MAX_SAMPLE = 40;
const MIN_SAMPLE = 5;
const QUOTE = 6;
// The turns this recent are already in the prompt, so the search skips them; sampling them would
// count a structural skip as a miss.
const RECENT_SKIP = 16;
const MIN_CHARS = 20;

function floorOf(line) {
    const match = /^- 第 (\d+) 条/.exec(String(line || ''));
    return match ? Number(match[1]) : 0;
}

function run(options) {
    const dataRoot = options && options.dataRoot;
    const fileName = options && options.fileName;
    const messages = Array.isArray(options && options.messages) ? options.messages : [];
    const limit = Number(options && options.limit) || 6;
    const asked = Number(options && options.count) || SAMPLE;
    const count = Math.max(MIN_SAMPLE, Math.min(MAX_SAMPLE, asked));
    if (!dataRoot || !fileName) return { checked: 0, hits: 0, limit: limit, rate: 0, reason: 'no_chat' };

    const lastUsable = messages.length - RECENT_SKIP;
    const pool = [];
    for (let position = 0; position < lastUsable; position += 1) {
        const text = String((messages[position] && messages[position].text) || '');
        if (text.length >= MIN_CHARS) pool.push({ position: position, text: text });
    }
    if (pool.length < MIN_SAMPLE) {
        return { checked: 0, hits: 0, limit: limit, rate: 0, reason: 'too_short' };
    }

    const take = Math.min(count, pool.length);
    const step = pool.length / take;
    let hits = 0;
    let checked = 0;
    for (let i = 0; i < take; i += 1) {
        const row = pool[Math.floor(i * step)];
        const at = Math.max(0, Math.floor(row.text.length / 2) - Math.floor(QUOTE / 2));
        const quote = row.text.slice(at, at + QUOTE);
        if (quote.length < QUOTE) continue;
        checked += 1;
        const found = retrieval.snippets(dataRoot, fileName, quote, {
            budgetChars: 1200,
            limit: limit,
            characterId: options.characterId,
        });
        const floors = (found.lines || []).map(floorOf);
        if (floors.indexOf(row.position + 1) >= 0) hits += 1;
    }
    return {
        checked: checked,
        hits: hits,
        limit: limit,
        rate: checked ? Math.round(hits * 100 / checked) : 0,
    };
}

module.exports = {
    run: run,
    QUOTE: QUOTE,
    RECENT_SKIP: RECENT_SKIP,
};
