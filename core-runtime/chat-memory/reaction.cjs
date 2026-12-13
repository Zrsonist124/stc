'use strict';
// The reaction layer: state maintenance rides on the reply the model was already going to write.
//
// The injected prompt asks for one trailing <state-update> line describing what changed in this
// turn. This module tees the response on its way to the page (streamed or whole, both arrive
// through response.write/end), pulls the last well-formed tag out of the assembled text, and
// hands the parsed object to a callback that folds it into the state units. The reply itself is
// never modified here: the tag is stripped where the chat is saved (a patched save endpoint) and
// hidden while rendered (tavern-mobile-inject.js), because a tag can straddle two SSE events and
// byte-level stripping of a split tag corrupts the event it started in.
//
// Failure is silent by design: a model that ignores the protocol costs nothing, and a malformed
// tag must never break the generation that produced it.

const TAG_OPEN = '<state-update>';
const TAG_CLOSE = '</state-update>';
const MAX_TEXT = 512 * 1024;

/**
 * The last complete tag in the reply. JSON inside the tag may arrive string-escaped when it
 * passed through an SSE payload, so parsing tries the raw span first and an unescaped variant
 * second; anything else returns null.
 */
function parseLast(text) {
    if (typeof text !== 'string' || text.length === 0) return null;
    const start = text.lastIndexOf(TAG_OPEN);
    if (start < 0) return null;
    const end = text.indexOf(TAG_CLOSE, start + TAG_OPEN.length);
    if (end < 0) return null;
    const body = text.slice(start + TAG_OPEN.length, end).trim();
    if (!body || body.length > MAX_TEXT) return null;
    for (const candidate of [body, body.replace(/\\"/g, '"').replace(/\\n/g, '\n')]) {
        try {
            const parsed = JSON.parse(candidate);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
        } catch (error) { /* try the next shape */ }
    }
    return null;
}

/**
 * Wraps write/end the same way the old usage tracer did. `onReply` runs once with the full
 * assembled text after the response closes; a reply that never reaches end (client disconnect)
 * leaves nothing behind.
 */
function attach(response, onReply, options) {
    if (!response || typeof response.write !== 'function' || typeof response.end !== 'function') {
        return false;
    }
    if (response.stctrlStateTee) return false;
    response.stctrlStateTee = true;
    if (typeof onReply !== 'function') return false;

    // A refusal is a few hundred bytes; a reply the caller is not going to read does not need
    // half a megabyte kept for it. Callers that only want the error pass a smaller limit.
    const limit = options && typeof options.limit === 'number' && options.limit > 0
        ? Math.min(options.limit, MAX_TEXT)
        : MAX_TEXT;

    let text = '';
    let done = false;
    const append = function (chunk) {
        if (done || chunk === undefined || chunk === null) return;
        const piece = typeof chunk === 'string'
            ? chunk
            : (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : '');
        if (!piece) return;
        text = text.length + piece.length > limit ? text + piece.slice(0, limit - text.length) : text + piece;
    };

    const originalWrite = response.write.bind(response);
    const originalEnd = response.end.bind(response);
    response.write = function (chunk, ...rest) {
        append(chunk);
        return originalWrite(chunk, ...rest);
    };
    response.end = function (chunk, ...rest) {
        append(chunk);
        if (!done) {
            done = true;
            try {
                onReply(text);
            } catch (error) {
                console.warn('[chat-memory] reaction parse failed:', error.message);
            }
        }
        return originalEnd(chunk, ...rest);
    };
    return true;
}

/**
 * The assistant's own words out of the raw response, for readers that need the reply rather than
 * the tag. Handles a whole JSON body and an SSE stream; anything else falls back to the raw text
 * with the tag removed, which is right for the plain-text providers.
 */
function assistantText(raw) {
    if (typeof raw !== 'string' || !raw) return '';
    const cleaned = raw.replace(/<state-update>[\s\S]*?<\/state-update>/g, '');
    const whole = cleaned.trim();
    if (whole.startsWith('{')) {
        try {
            const payload = JSON.parse(whole);
            const choice = payload && Array.isArray(payload.choices) ? payload.choices[0] : null;
            const message = choice && choice.message;
            if (message && typeof message.content === 'string') return message.content;
        } catch (error) { /* not a whole JSON body */ }
    }
    const pieces = [];
    let sawEvent = false;
    for (const line of cleaned.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const body = trimmed.slice(5).trim();
        if (!body || body === '[DONE]') continue;
        sawEvent = true;
        try {
            const event = JSON.parse(body);
            const choice = event && Array.isArray(event.choices) ? event.choices[0] : null;
            if (!choice) continue;
            if (choice.delta && typeof choice.delta.content === 'string') pieces.push(choice.delta.content);
            else if (choice.message && typeof choice.message.content === 'string') pieces.push(choice.message.content);
        } catch (error) { /* one broken event must not void the rest */ }
    }
    if (sawEvent) return pieces.join('');
    return cleaned;
}

/**
 * The provider's own sentence for a refused request.
 *
 * A 400 arrives as JSON with the reason inside: {"error":{"message":"This model's maximum context
 * length is 163840 tokens…"}}, a bare {"message":…}, or an HTML page from a gateway that failed
 * before the model ran. The chat page shows only "Bad Request", which names neither the limit nor
 * the number, so the sentence is kept here instead of being thrown away with the body.
 */
function failureText(raw) {
    if (typeof raw !== 'string' || !raw) return '';
    const whole = raw.trim();
    const pick = function (payload) {
        if (!payload || typeof payload !== 'object') return '';
        const error = payload.error;
        if (typeof error === 'string') return error;
        if (error && typeof error.message === 'string') return error.message;
        if (typeof payload.message === 'string') return payload.message;
        if (typeof payload.detail === 'string') return payload.detail;
        if (typeof payload.msg === 'string') return payload.msg;
        return '';
    };
    let message = '';
    // The whole body, or the events of a stream that failed after it opened.
    if (whole.startsWith('{') || whole.startsWith('[')) {
        try {
            message = pick(JSON.parse(whole));
        } catch (error) { /* handled below */ }
    }
    if (!message) {
        for (const line of whole.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            try {
                message = pick(JSON.parse(trimmed.slice(5).trim()));
            } catch (error) { /* one broken event is not the answer */ }
            if (message) break;
        }
    }
    // An HTML page: keep its words, drop its markup.
    if (!message) message = whole.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    return message.slice(0, 300);
}

module.exports = {
    TAG_OPEN: TAG_OPEN,
    TAG_CLOSE: TAG_CLOSE,
    parseLast: parseLast,
    attach: attach,
    assistantText: assistantText,
    failureText: failureText,
};
