'use strict';
// What a prompt spends, counted per message.
//
// Two jobs here. The first is the number the budget is worked out from: counting every character
// at the Chinese rate made an English chat look full when half the window was free, and the memory
// block was dropped for no reason, so the two scripts are counted apart.
//
// The second is naming what filled it. A single system message carrying the card and the lore book
// can be most of a request, and neither the core's settings nor the memory page shows that: the
// request is one array of messages and only the total is ever displayed. The six largest are kept
// with their opening words, which is enough to tell the reader which part has to go.

// Chinese runs near 1.5 characters per token, Latin near four; both figures lean high so the
// estimate over-reserves rather than overruns.
const TOKENS_PER_WIDE_CHAR = 0.7;
const TOKENS_PER_NARROW_CHAR = 0.3;
const HEAD_CHARS = 32;
// Enough to see the shape of a request without copying the whole prompt into the trace.
const PARTS_KEPT = 6;

const WIDE = /[\u3000-\u303f\u4e00-\u9fff\uac00-\ud7af\uff00-\uffef]/g;

// Room kept back so the provider's own accounting does not land on the wrong side of the line.
const PROMPT_MARGIN_TOKENS = 1024;

/** Tokens one stretch of text spends. */
function weighText(text) {
    const value = typeof text === 'string' ? text : '';
    const wide = (value.match(WIDE) || []).length;
    return wide * TOKENS_PER_WIDE_CHAR + (value.length - wide) * TOKENS_PER_NARROW_CHAR;
}

/** The text a message carries, whether it is a plain string or a list of parts. */
function textOf(message) {
    const content = message && message.content;
    if (typeof content === 'string') return [content];
    if (!Array.isArray(content)) return [];
    const texts = [];
    for (const piece of content) {
        if (piece && typeof piece.text === 'string') texts.push(piece.text);
    }
    return texts;
}

function headOf(text) {
    const flat = String(text || '').replace(/\s+/g, ' ');
    return flat.length > HEAD_CHARS ? flat.slice(0, HEAD_CHARS) + '…' : flat;
}

/**
 * Turns the request's messages into a total and the parts that spend the most.
 *
 * `index` is the position in the array, so the reader can count the same message in the request.
 */
function weighPrompt(messages) {
    const parts = [];
    let tokens = 0;
    (Array.isArray(messages) ? messages : []).forEach(function (message, index) {
        const texts = textOf(message);
        let spend = 0;
        let chars = 0;
        for (const text of texts) {
            spend += weighText(text);
            chars += text.length;
        }
        const value = Math.ceil(spend);
        tokens += value;
        if (value <= 0) return;
        parts.push({
            index: index,
            role: String((message && message.role) || ''),
            tokens: value,
            chars: chars,
            head: headOf(texts.join(' ')),
        });
    });
    parts.sort(function (a, b) { return b.tokens - a.tokens; });
    return { tokens: tokens, parts: parts.slice(0, PARTS_KEPT) };
}

/**
 * How much of the window is left for a block, and whether there is any.
 *
 * The ceiling is the window the core itself trims to, minus the reply and the margin. It was a
 * fixed 120k once, as a stand-in for "any window in common use" — and a chat the reader had given
 * a million tokens was then judged full at 120k, so it never got a block again. The window is the
 * only number that knows how full is full.
 *
 * `roomChars` is the free space in characters, at the Chinese rate, because that is the unit the
 * block is assembled in.
 */
function roomFor(limits, spentTokens) {
    const prompt = Number(limits && limits.promptTokens) || 0;
    const reply = Number(limits && limits.replyTokens) || 0;
    const ceiling = prompt - reply - PROMPT_MARGIN_TOKENS;
    const crowded = spentTokens > ceiling;
    return {
        ceiling: ceiling,
        crowded: crowded,
        roomChars: crowded ? 0 : Math.floor((ceiling - spentTokens) / TOKENS_PER_WIDE_CHAR),
    };
}

module.exports = {
    TOKENS_PER_WIDE_CHAR: TOKENS_PER_WIDE_CHAR,
    PROMPT_MARGIN_TOKENS: PROMPT_MARGIN_TOKENS,
    HEAD_CHARS: HEAD_CHARS,
    PARTS_KEPT: PARTS_KEPT,
    weighText: weighText,
    weighPrompt: weighPrompt,
    roomFor: roomFor,
};
