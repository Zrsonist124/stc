'use strict';
// Local BM25 over one chat file.
//
// A summary keeps the arc, not the props: measured on real chats the injected block is about
// 0.2% of the transcript, while a plain lexical search over the turns finds the right turn for a
// detail question almost every time. This module is that search and nothing else: no model, no
// embedding, no network, so it costs nothing per generation.
//
// The index is per chat file and cached by mtime+size. Rebuilding is bounded to one attempt per
// REFRESH_MS because the tavern rewrites the file on every save: without the floor a long stream
// would re-tokenize the whole chat on each turn.

const fs = require('node:fs');
const path = require('node:path');
const lexicon = require('./lexicon.cjs');
const bridges = require('./bridges.cjs');
const semantic = require('./semantic.cjs');
const coreOpts = require('./core-opts.cjs');
const store = require('./vector-store.cjs');

const REFRESH_MS = 15000;
const CACHE_LIMIT = 4;
const TAIL_SKIP = 2;
// Turns this recent are already in the prompt; repeating them would spend budget on a duplicate.
const RECENT_SKIP = 16;
const MIN_MATCHES = 3;
// Turns in which a matched word may appear and still count as a name rather than a connective.
// Three, not two: the question's own turn is indexed too, so a name the reader mentions once
// already sits at two, and a name mentioned twice looked as common as a connective.
const RARE_DF = 3;
const SNIPPET_CHARS = 220;
const CONTEXT_CHARS = 60;
const MIN_SCORE_RATIO = 0.35;

// Query grams made only of function characters match every turn and turn the ranking back into
// "whatever is newest". A content gram — a name, a prop, a verb — is the signal.
const FUNCTION_CHARS = new Set('的了是在有我不你他她它吗呢吧啊呀哦么也都被把和跟对让'.split(''));

const K1 = 1.5;
const B = 0.75;
// A shared concept group is worth between one and about three word hits, scaled by how rare the
// group is in this chat. A group every other turn touches (somebody looking at something) is worth
// little; one that only two turns touch (a key changing hands) is worth a lot. The bonus can make a
// paraphrase a candidate, but a turn that carries the reader's actual words still outranks it.
const CONCEPT_BONUS = 1.5;
const CONCEPT_MAX = 3;

// Fusion is by reciprocal rank, not by product. The two signals do not share a scale — BM25 over
// a long chat reaches the tens while a cosine stays under one — so multiplying a similarity into
// the lexical score can only reorder rows that already sit close together. Ranking each list on
// its own and adding 1/(k+rank) is what lets a turn the words ranked fourth and the vector ranked
// first outrank the turn the words ranked first, which the product could not express.
//
// k stays small because the pool is one chat: the turns a question can reach run to the dozens,
// not to a corpus. At 60 the first forty ranks differ by less than a per cent, and fusion would
// only be saying "appeared in both lists".
const RRF_K = 20;
// Background warming: one round asks for a few batches, then yields so a concurrent request can run.
// Sentences outnumber floors several times over, and one round only clears a few dozen: a long
// role-play needs minutes of device time to fill. Bounded all the same, so a chat that keeps failing
// cannot warm forever, and the request path works with whatever arrived.
const WARM_ROUNDS = 160;
const WARM_ROUND_MS = 4000;
const WARM_YIELD_MS = 250;
// Pause between batches when the reader asks for a lighter run. Short enough that the pass still
// finishes in a sitting, long enough for the scheduler to run something else in between.
const WARM_PAUSE_MS = 150;
// The vector list only ever takes a seat, it never outvotes the words. A weighted fusion was tried
// at 0.7 and measured on two archives: a turn that ranked second by words and first by vector
// outranked the answering turn that ranked first by words and had no similarity, and the block lost
// three answers on the narrative archive. The cause is not the weight but the gate: both admission
// rules are relative to the pool, so in a stretch where every turn sits near the same cosine the
// noise clears them together with the answer. No weight fixes that; a weight of zero means the
// vector can still supply a seat the words left empty, and nothing else.
const RRF_VECTOR = 0;
// What share of the pool may take the reserved seat, and how far above the pool's middle a turn
// has to stand to qualify.
//
// Both are relative to the pool on purpose. An absolute band is true for exactly one model: a
// reader who points recall at their own /embeddings service gets similarities in a different
// range, and a fixed cut then either rejects every turn or admits all of them — silently,
// because a rejected seat looks exactly like a question with no paraphrase in it.
//
// Measured on six hand-written paraphrase questions the answering turn sat 0.10-0.19 above the
// pool's median; an unrelated question's best turn sat 0.07 above it. A flat pool therefore
// clears neither condition, which is what keeps a same-story chat from lifting every row at once.
const SEMANTIC_SEAT_SHARE = 0.9;
const SEMANTIC_MARGIN = 0.06;

const cache = new Map();
// Similarities computed for a question by prefetchSemantic, keyed by the index they belong to so
// a rewritten chat file drops them with the index itself.
let semanticCache = new WeakMap();

function tokenize(text) {
    const out = [];
    const value = String(text || '');
    const latin = value.toLowerCase().match(/[a-z0-9_]{2,}/g);
    if (latin) out.push.apply(out, latin);
    const cjk = value.replace(/[\s，。；：！？、"'"“”‘’（）()《》【】]+/g, '');
    for (let i = 0; i < cjk.length - 1; i += 1) {
        const pair = cjk.slice(i, i + 2);
        if (!/^[\u4e00-\u9fff]{2}$/.test(pair)) continue;
        // A gram of two function characters occurs in almost every turn, so it
        // buys no discrimination and quietly fills the minimum-match count.
        if (FUNCTION_CHARS.has(pair[0]) && FUNCTION_CHARS.has(pair[1])) continue;
        out.push(pair);
    }
    return out;
}

/** Walks the chat directories without parsing them: only the file name is needed to find the file. */
function findChatFile(dataRoot, fileName, characterId) {
    if (!dataRoot || !fileName) return null;
    const root = path.join(dataRoot, 'default-user', 'chats');
    let dirs = [];
    try {
        dirs = fs.readdirSync(root, { withFileTypes: true }).filter(function (entry) {
            return entry.isDirectory();
        });
    } catch (error) {
        return null;
    }
    // The tavern's chat reference is the bare name ("story - 2026-07-13@22h…"), while the file on
    // disk carries the extension. Joining the name alone missed every chat, so the excerpt half of
    // the block silently produced nothing on the device while the memory half worked.
    const candidates = [fileName, fileName + '.jsonl', fileName + '.json'];
    const matches = [];
    for (const dir of dirs) {
        for (const name of candidates) {
            const candidate = path.join(root, dir.name, name);
            try {
                if (fs.statSync(candidate).isFile()) {
                    matches.push({ owner: dir.name, file: candidate });
                    break;
                }
            } catch (error) { /* not in this character */ }
        }
    }
    // The file name does not identify a chat — the tavern names them by date — so the character
    // is what picks one. With a scope, only that character's directory counts; without one, two
    // matches are two different chats and returning either would put another character's turns
    // into this prompt.
    if (characterId) {
        const exact = matches.find(function (row) { return row.owner === characterId; });
        return exact ? exact.file : null;
    }
    return matches.length === 1 ? matches[0].file : null;
}

function readMessages(file) {
    const raw = fs.readFileSync(file, 'utf8');
    const lines = raw.split('\n');
    const messages = [];
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let row = null;
        try {
            row = JSON.parse(trimmed);
        } catch (error) {
            continue;
        }
        if (!row || typeof row !== 'object' || !('mes' in row)) continue;
        if (row.is_system) continue;
        messages.push({
            text: typeof row.mes === 'string' ? row.mes : '',
            name: typeof row.name === 'string' ? row.name : '',
            isUser: Boolean(row.is_user),
        });
    }
    return messages;
}

/**
 * The prose of a turn, with the machinery around it removed.
 *
 * A generated turn in this chat carries <think>, <dream_plot>, <dream_body> and similar blocks
 * alongside the actual scene. Indexing them made every question match the direction words in
 * excerpt then spent its budget on markup that answers nothing.
 */
function stripMarkup(text) {
    return String(text || '')
        // Only the internal monologue goes: it is machine talk about the scene, not the scene,
        // and it matches every question about what to write next. The prose itself lives inside
        // <original> / <paragraph>, so stripping paired blocks wholesale deleted the answer.
        .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, ' ')
        .replace(/<\/?(think|dream_plot|dream_body|paragraph|original|content|analysis|reasoning)\b[^>]*>/gi, ' ')
        .replace(/<[^>]{1,200}>/g, ' ')
        .replace(/[ \t\u3000]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/** Up to `limit` sentences of `prose` that share the most weight with the question, in order. */
function bestSentences(prose, weights, limit) {
    const parts = String(prose || '').split(/(?<=[。！？!?])|\n+/);
    const scored = [];
    parts.forEach(function (part, index) {
        const text = part.trim();
        if (text.length < 6) return;
        const tokens = tokenize(text);
        if (!tokens.length) return;
        let score = 0;
        tokens.forEach(function (token) {
            const weight = weights.get(token);
            if (weight) score += weight;
        });
        // Length-normalised so a long paragraph cannot win on size alone, then nudged by position
        // so the opening sentence of a turn still wins ties: it usually carries the subject.
        scored.push({ index: index, text: text, score: score / Math.sqrt(tokens.length) });
    });
    if (!scored.length) return [];
    const best = scored.filter(function (row) { return row.score > 0; })
        .sort(function (a, b) { return b.score - a.score; })
        .slice(0, limit)
        .sort(function (a, b) { return a.index - b.index; });
    return best.length ? best.map(function (row) { return row.text; }) : [];
}

function buildIndex(file) {
    const stat = fs.statSync(file);
    const messages = readMessages(file).map(function (message) {
        return Object.assign({}, message, { prose: stripMarkup(message.text) });
    });
    const docs = messages.map(function (message) { return tokenize(message.prose); });
    // The concepts each turn touches, computed once here: the alternative is re-checking every
    // group on every query, which is the same work on every generation instead of on save.
    const concepts = docs.map(function (tokens) { return lexicon.conceptsOf(tokens); });
    // Term frequencies per turn, counted once when the index is built. Filtering the token array
    // per query word per turn yields the same number at the price of a nested scan over the whole
    // chat on every generation.
    const freqs = docs.map(function (tokens) {
        const counts = new Map();
        for (let i = 0; i < tokens.length; i += 1) {
            counts.set(tokens[i], (counts.get(tokens[i]) || 0) + 1);
        }
        return counts;
    });
    const df = new Map();
    docs.forEach(function (tokens) {
        new Set(tokens).forEach(function (token) {
            df.set(token, (df.get(token) || 0) + 1);
        });
    });
    const conceptDf = new Map();
    concepts.forEach(function (set) {
        set.forEach(function (id) { conceptDf.set(id, (conceptDf.get(id) || 0) + 1); });
    });
    const total = docs.reduce(function (sum, tokens) { return sum + tokens.length; }, 0);
    return {
        file: file,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        builtAt: Date.now(),
        messages: messages,
        docs: docs,
        freqs: freqs,
        concepts: concepts,
        conceptDf: conceptDf,
        df: df,
        avgdl: docs.length ? total / docs.length : 0,
    };
}

function indexFor(dataRoot, fileName, options) {
    const file = findChatFile(dataRoot, fileName, options && options.characterId);
    if (!file) return null;
    const refreshMs = options && typeof options.refreshMs === 'number' ? options.refreshMs : REFRESH_MS;
    const cached = cache.get(file);
    if (cached) {
        let stat = null;
        try {
            stat = fs.statSync(file);
        } catch (error) {
            cache.delete(file);
            return null;
        }
        if (stat.mtimeMs === cached.mtimeMs && stat.size === cached.size) {
            cached.hitAt = Date.now();
            return cached;
        }
        if (Date.now() - cached.builtAt < refreshMs) return cached;
    }
    const built = buildIndex(file);
    built.hitAt = Date.now();
    if (cache.size >= CACHE_LIMIT) {
        let oldestKey = null;
        let oldest = Infinity;
        cache.forEach(function (value, key) {
            if (value.hitAt < oldest) {
                oldest = value.hitAt;
                oldestKey = key;
            }
        });
        if (oldestKey) cache.delete(oldestKey);
    }
    cache.set(file, built);
    return built;
}

/**
 * Ranked turns for a weighted query.
 *
 * A turn is a candidate when it carries enough of the reader's own words, or when it shares enough
 * concepts with the question for a paraphrase to count. The second path is what lets a question
 * about where somebody lives reach the turn that says they are staying at an inn; it is gated on
 * strong concepts so a pair of everyday verbs cannot carry it on their own.
 */
function score(index, weights, queryConcepts, widened, options) {
    const n = index.docs.length;
    const counts = weights instanceof Map ? weights : new Map();
    const strong = lexicon.strongConcepts(queryConcepts || new Set());
    const learned = widened && widened.learned instanceof Set ? widened.learned : null;
    const targets = widened && Array.isArray(widened.targets) ? widened.targets : [];
    // The people the reader named in the question itself, as opposed to the cast on stage.
    const named = Array.isArray(options && options.named) ? options.named : [];
    // When a vector is available the rejected rows are still wanted: a turn that shares no words
    // with the question is exactly the case a paraphrase needs, and the caller re-admits it on
    // similarity alone. Without vectors the filter stays where it was, cheapest path first.
    const keepRejected = Boolean(options && options.keepRejected);
    // How many of the question's own words exist at all. A turn carrying every one of them is not
    // a coincidence, and that is the case a short quotation falls into: five bigrams from the
    // middle of a turn, all of them everyday, share no rare word and were being refused.
    let content = 0;
    counts.forEach(function (weight) { if (weight >= 1) content += 1; });
    const rows = [];
    index.docs.forEach(function (tokens, position) {
        if (!tokens.length) return;
        const freqMap = index.freqs[position];
        let direct = 0;
        let bridged = 0;
        let rare = 0;
        let namedHit = false;
        let value = 0;
        counts.forEach(function (weight, token) {
            const freq = freqMap.get(token) || 0;
            if (!freq) return;
            const df = index.df.get(token) || 0;
            if (weight >= 1) {
                direct += 1;
                // A word this chat used in one or two turns only is a name or a thing, not a
                // connective: one of those is worth more than three everyday words. It is what
                // lets a short question that is mostly one name reach the line that says it.
                // A bigram built across a connective is the edge of two words, not a word, and
                // calling those rare made the general tail of a question look like evidence for
                // whatever turn happened to carry it.
                if (df > 0 && df <= RARE_DF && !FUNCTION_CHARS.has(token[0]) && !FUNCTION_CHARS.has(token[1])) {
                    rare += 1;
                }
            } else if (learned && learned.has(token)) bridged += 1;
            const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
            const norm = freq + K1 * (1 - B + B * tokens.length / Math.max(index.avgdl, 1));
            value += idf * (freq * (K1 + 1)) / norm * Math.min(weight, 3);
        });
        // A learned name appearing whole in the turn is a paraphrase the word count alone cannot reach.
        if (targets.length) {
            const text = index.messages[position].text || '';
            for (const target of targets) {
                if (text.indexOf(target) >= 0) bridged += 1;
            }
        }
        // A turn that names somebody the reader just named is about that person by construction.
        // Asking what one character is doing gives one usable word and two pronouns, so the word
        // count alone refused every turn that could answer it.
        if (named.length) {
            const text = index.messages[position].text || '';
            for (const person of named) {
                if (text.indexOf(person) >= 0) { namedHit = true; break; }
            }
        }
        const docConcepts = index.concepts[position] || new Set();
        let bonus = 0;
        let shared = 0;
        strong.forEach(function (id) {
            if (!docConcepts.has(id)) return;
            shared += 1;
            const df = index.conceptDf.get(id) || 0;
            const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
            bonus += Math.min(1 + idf, CONCEPT_MAX);
        });
        // A paraphrase has no words in common by definition, so sharing a strong concept is enough
        // to become a candidate; the score and the floor decide whether it survives.
        // A name learned from this chat may carry a turn on its own: it is the exact other word
        // for what was asked, which is what the reader's own word count cannot supply.
        // A short question naming one thing has fewer than three content words to match, so the fixed
        // gate rejected it outright while a long one sailed through. Ask for one less than the
        // question has, and never fewer than one.
        const needed = Math.max(1, Math.min(MIN_MATCHES, counts.size - 1));
        // A long question drags in ordinary words — pronouns, "what", "one of them" — that every
        // turn in the chat already shares, so three accidental hits let a question about something
        // else be answered with three unrelated turns. Past four bigrams the question has to touch
        // one term this chat rarely uses: a name, a prop, a place.
        const wantsRare = counts.size >= 5;
        // A rare-word match only counts when it is most of what was asked: a three-word question
        // about a person is largely the name, while a longer question that merely mentions one is
        // mostly about something else. Without the share, any question
        // that mentions a person would pull that person's introduction into the block.
        const share = direct / Math.max(counts.size, 1);
        const passes = (direct >= needed && (!wantsRare || rare >= 1))
            || shared >= 1 || bridged >= 1
            || (rare >= 1 && share >= 0.33)
            // Two words this chat almost never uses, both in one turn. A three-character name
            // yields only two bigrams, so the fixed minimum of three turned it away while the
            // stray bigram across its edge was what reached three.
            || rare >= 2
            || namedHit
            // Every word of the question in one turn. Short quotations live here: they are all
            // everyday words, so the rare-word rule would turn them away.
            || (content >= 2 && direct === content);
        if (!passes && !keepRejected) return;
        value += bonus * CONCEPT_BONUS;
        rows.push({
            position: position,
            score: value,
            matched: direct,
            shared: shared,
            bridged: bridged,
            passes: passes,
        });
    });
    rows.sort(function (a, b) { return b.score - a.score; });
    return rows;
}

function clip(text, limit) {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    return value.length > limit ? value.slice(0, limit) + '…' : value;
}

/**
 * Whether a similarity is strong enough to put a turn in the vector list.
 *
 * Two conditions, because either alone was wrong on real data. "Stands clear of the pool's own
 * middle" says this turn is not just one of many similarly related ones, which is what stops a
 * same-story conversation from looking uniformly relevant; "is in the top of this pool" says it
 * beats the other candidates for this question, in whatever range this model happens to answer.
 * Both are relative, so the rule does not need recalibrating when the reader points recall at a
 * different embedding service.
 */
function strongAt(sims, entry, position) {
    if (!sims || !entry) return false;
    const value = sims.get(position);
    if (typeof value !== 'number') return false;
    if (value - entry.median < SEMANTIC_MARGIN) return false;
    return typeof entry.cut !== 'number' || value >= entry.cut;
}

/**
 * Whether a turn is the question itself, or a piece of it.
 *
 * The chat keeps the reader's own lines, so the question they are asking now is often already in
 * the transcript — sometimes verbatim, from the last time they asked. Quoting it back spends a
 * line of the block on something the model is being asked anyway, and it pushed the answer out.
 */
function echoesQuery(message, query) {
    const strip = function (value) {
        return String(value || '').replace(/[\s，。、；：！？"'“”‘’()（）…—\-\u3000]/g, '');
    };
    const turn = strip(message.prose || message.text);
    if (turn.length < 4) return false;
    return strip(query).indexOf(turn) >= 0;
}

/**
 * A key that treats identical turns as one.
 *
 * Generated turns repeat stage directions, and an author who pasted the same paragraph twice
 * leaves two runs of the same words in the transcript. Three of them in the block spend three
 * lines to say one thing, and they push out the line that says something else.
 *
 * The whole text, not its opening: two turns that start the same way and diverge are two
 * different things that happened, and collapsing them would lose the second.
 */
function dedupeKey(message) {
    return String(message.prose || message.text || '')
        .replace(/[\s，。、；：！？"'“”‘’()（）…—\-\u3000]/g, '');
}

/** The question, the weights and the last usable turn — computed once, shared by both passes. */
function prepare(index, query, settings) {
    const key = String(query || '').slice(-400);
    const queryTokens = tokenize(key);
    // A two-character word is one gram, and the floor of two threw it away: a reader asking about
    // one word — a name, a prop — got nothing back, whether the message was that short or the
    // question came from the search box. One gram is allowed when it is a content gram; a single
    // character yields none at all, so a bare acknowledgement still reaches nothing.
    if (!queryTokens.length) return null;
    // The reader's own words, the rest of their synonym groups, and the equivalences this chat
    // itself uses — the last at a discount, so a learned pair widens without outranking.
    const widened = bridges.widen(lexicon.expand(queryTokens), settings.bridges, key);
    const lastUseful = index.messages.length - TAIL_SKIP - RECENT_SKIP - 1;
    if (lastUseful < 0) return null;
    return {
        key: key,
        weights: widened.weights,
        widened: widened,
        queryConcepts: lexicon.conceptsOf(queryTokens),
        lastUseful: lastUseful,
    };
}

/**
 * The texts one floor contributes to the vector pool.
 *
 * A floor is not one subject. A role-play turn holds several speakers, ends one scene and starts
 * another, and the sentence that answers a later question is a small part of it — measured on a real
 * chat, the whole-floor cosine sat at 0.0-0.52 while the best sentence inside the same floor was
 * 0.46-0.77. One vector per floor averages those sentences together and lands on something close to
 * none of them, so each sentence is embedded on its own and the floor keeps its best match.
 *
 * Nothing is sampled out. Two cheaper shapes were measured on the same archive — a dozen sentences
 * per floor, and only the <revised> blocks — and both gave back most of the gain: the same event
 * written twice (draft and rewrite) and described once more in the model's own notes is three
 * chances for a vector to land near the question, and dropping two of them loses answers that the
 * scene text alone did not carry.
 */
function vectorUnits(index, position) {
    const message = index.messages[position];
    const prose = String(message.prose || message.text || '');
    const parts = prose.split(/(?<=[。！？!?])|\n+/)
        .map(function (part) { return part.trim(); })
        .filter(function (part) { return part.length >= 6; })
        .map(function (part) { return part.slice(0, 200); });
    if (parts.length) return parts;
    // A floor too short to split still counts: a terse reply is often exactly what gets asked about.
    const whole = prose.trim().slice(0, 400);
    return whole ? [whole] : [];
}

/** The similarities and the pool's own median, which admission is measured against. */
function similarityEntry(index, key) {
    const perIndex = semanticCache.get(index);
    if (!perIndex) return null;
    return perIndex.get(key) || null;
}

/**
 * Ask for vectors before the prompt is built.
 *
 * The engine's ranking is synchronous and the vector sources are not, so the two halves are
 * split here: this runs in the request handler, which is already async, and `snippets` later
 * reads what it left behind. A caller that never runs this gets the lexical ranking exactly as
 * it was — that is the whole fallback story, no flag needed.
 */
async function prefetchSemantic(dataRoot, fileName, query, options) {
    const settings = options || {};
    try {
        if (!semantic.enabled(settings.coreRoot)) return null;
        const index = indexFor(dataRoot, fileName, settings);
        if (!index || !index.messages.length) return null;
        // Vectors from an earlier run are on disk. Without this read, every restart looks like
        // a chat that was never indexed and the request spends its deadline recomputing them.
        store.load(dataRoot, fileName, { coreRoot: settings.coreRoot });
        const prepared = prepare(index, query, settings);
        if (!prepared) return null;
        // The pool is the lexical ranking's own head, so a vector can only reorder what the words
        // already found — except for the ones the gate rejected, which ride along and may be
        // re-admitted later.
        const pool = score(index, prepared.weights, prepared.queryConcepts, prepared.widened,
            { keepRejected: true })
            .filter(function (row) { return row.position <= prepared.lastUseful; })
            .sort(function (a, b) { return b.score - a.score; })
            .slice(0, semantic.POOL_LIMIT);
        if (!pool.length) return null;
        const units = [];
        const spans = [];
        pool.forEach(function (row) {
            const list = vectorUnits(index, row.position);
            spans.push({ position: row.position, from: units.length, count: list.length });
            for (const text of list) units.push(text);
        });
        if (!units.length) return null;
        const sims = await semantic.similarities(prepared.key, units, {
            deadlineMs: settings.semanticDeadlineMs,
        });
        if (!sims) return null;
        // The best sentence decides, not the mean: a floor is admitted because one line of it
        // matches, and averaging that line with the rest of the turn is what hid it in the first place.
        const map = new Map();
        spans.forEach(function (span) {
            let best = 0;
            for (let at = span.from; at < span.from + span.count; at += 1) {
                const value = sims[at];
                if (typeof value === 'number' && value > best) best = value;
            }
            if (best > 0) map.set(span.position, best);
        });
        if (!map.size) return null;
        const sorted = Array.from(map.values()).sort(function (a, b) { return a - b; });
        const median = sorted[Math.floor(sorted.length / 2)];
        // The top of this pool: whatever the model's scale, a turn in the top tenth is the one
        // worth a seat. A pool of five turns gives index 4, i.e. the best one.
        const cutAt = Math.min(sorted.length - 1, Math.floor(sorted.length * SEMANTIC_SEAT_SHARE));
        const cut = sorted[cutAt];
        let perIndex = semanticCache.get(index);
        if (!perIndex) {
            perIndex = new Map();
            semanticCache.set(index, perIndex);
        }
        // Four questions per index is the depth the prompt-cache leaf keeps; deeper than that and
        // the oldest entry is unlikely to be asked again before the chat is rewritten.
        perIndex.set(prepared.key, { sims: map, median: median, cut: cut, at: Date.now() });
        while (perIndex.size > 4) {
            const oldest = perIndex.keys().next().value;
            perIndex.delete(oldest);
        }
        return map;
    } catch (error) {
        // Vectors are an improvement, never a precondition: any failure leaves the lexical
        // ranking untouched rather than failing the generation.
        return null;
    }
}

/**
 * The turns worth putting back into the prompt for this query. Recent turns and the newest two
 * are excluded: they are either already in the prompt or still being written.
 */
function snippets(dataRoot, fileName, query, options) {
    const settings = options || {};
    const index = indexFor(dataRoot, fileName, settings);
    if (!index || !index.messages.length) return { lines: [], count: 0, chars: 0 };
    const prepared = prepare(index, query, settings);
    if (!prepared) return { lines: [], count: 0, chars: 0 };
    const semanticEntry = similarityEntry(index, prepared.key);
    const sims = semanticEntry ? semanticEntry.sims : null;

    const limit = settings.limit || 3;
    const budget = settings.budgetChars || 700;

    const people = Array.isArray(settings.people) ? settings.people.filter(function (p) {
        return typeof p === 'string' && p.length >= 2;
    }) : [];
    // Where the scene stands right now, as the state view records it.
    const place = typeof settings.place === 'string' ? settings.place.trim() : '';
    // A topic the reader asked to forget is not a scoring problem: the turn that carries it must
    // not be quoted back, however well it matches. Excerpts are the half of the block that quotes
    // the chat verbatim, so a forget that only cleaned the archive left the same words coming in
    // through this door.
    const forgotten = Array.isArray(settings.forgotten) ? settings.forgotten.filter(function (topic) {
        return typeof topic === 'string' && topic.length > 0;
    }) : [];
    // A name the reader typed is evidence whether or not it is on stage; the cast list is only
    // what the scene view happens to carry.
    const named = people.filter(function (p) { return prepared.key.indexOf(p) >= 0; });
    const scored = score(index, prepared.weights, prepared.queryConcepts, prepared.widened,
        { keepRejected: Boolean(sims), named: named }).filter(function (row) {
        if (row.position > prepared.lastUseful) return false;
        if (echoesQuery(index.messages[row.position], prepared.key)) return false;
        if (!forgotten.length) return true;
        const text = index.messages[row.position].text || '';
        return !forgotten.some(function (topic) { return text.indexOf(topic) >= 0; });
    });
    // Admission is the one place a vector outranks the words: a turn the gate rejected enters
    // only on a strong similarity. It joins the pool at its own lexical rank, so it is the fusion
    // below that carries it, not a reserved seat.
    let raw = scored;
    if (sims) {
        raw = [];
        scored.forEach(function (row) {
            if (row.passes) {
                raw.push(row);
                return;
            }
            if (!strongAt(sims, semanticEntry, row.position)) return;
            raw.push(Object.assign({}, row, { semantic: true }));
        });
    }
    if (!raw.length) return { lines: [], count: 0, chars: 0 };
    // Re-rank for the current scene: a turn that names someone on stage right now belongs to
    // the live storyline, while a turn naming nobody present is likely an old scene a vague
    // pronoun query woke up. Recency tilts the same direction, mildly.
    const rows = raw.map(function (row) {
        let boost = 1;
        if (people.length) {
            const text = index.messages[row.position].text || '';
            let named = false;
            for (const p of people) {
                if (text.indexOf(p) >= 0) { named = true; break; }
            }
            boost = named ? 1.8 : 0.6;
        }
        boost *= 0.8 + 0.7 * (row.position / Math.max(prepared.lastUseful, 1));
        // A place is weaker evidence than a person: narration names the room whether or not the
        // turn is about it. It is worth about one step of recency, well under the people's swing,
        // so it settles turns that are otherwise tied and leaves a clearly better match alone.
        if (place.length >= 2) {
            const text = index.messages[row.position].text || '';
            if (text.indexOf(place) >= 0) boost *= 1.4;
        }
        // A time word narrows the window the question is about. It multiplies the same score the
        // other signals produced, so it reorders candidates without inventing one.
        if (typeof settings.timeBias === 'function') {
            boost *= settings.timeBias(row.position, row.position);
        }
        let similarity = null;
        let strong = false;
        if (sims) {
            const value = sims.get(row.position);
            if (typeof value === 'number') {
                similarity = semantic.normalize(value);
                strong = strongAt(sims, semanticEntry, row.position);
            }
        }
        return {
            position: row.position,
            // The lexical score, with the scene and time cues already applied. It is what the
            // word list ranks and what the cut-off is drawn from: a fused score is a rank
            // expression, so lifting one row with a similarity would raise the bar for the rest
            // and evict rows worth showing — measured on a verbatim question, it dropped two of
            // three.
            plain: row.score * boost,
            similarity: similarity,
            matched: row.matched,
            shared: row.shared,
            semantic: row.semantic === true,
            strong: strong,
        };
    });
    // Two lists, each ranked on its own terms: the words by the score above, the vector by
    // similarity. Only turns that cleared `strongAt` join the vector list, so a similarity that
    // is high across the whole pool leaves the lexical order exactly as it was instead of
    // shuffling it.
    const lexical = rows.slice().sort(function (a, b) { return b.plain - a.plain; });
    lexical.forEach(function (row, at) { row.lexRank = at + 1; });
    if (sims) {
        const vector = rows.filter(function (row) { return row.strong === true; })
            .sort(function (a, b) { return b.similarity - a.similarity; });
        vector.forEach(function (row, at) { row.vecRank = at + 1; });
    }
    rows.forEach(function (row) {
        row.score = 1 / (RRF_K + row.lexRank)
            + (row.vecRank ? RRF_VECTOR / (RRF_K + row.vecRank) : 0);
    });
    rows.sort(function (a, b) { return b.score - a.score || b.plain - a.plain; });
    let plainBest = 0;
    rows.forEach(function (row) { if (row.plain > plainBest) plainBest = row.plain; });
    const floor = plainBest * MIN_SCORE_RATIO;

    // Selection is separated from rendering because one line is decided by a different rule:
    // the best turn that only the vector found. It is chosen before the budget is spent, so a
    // long neighbour note on another line cannot squeeze it out by accident.
    const chosen = [];
    const said = new Set();
    for (const row of rows) {
        if (chosen.length >= limit) break;
        // The cut-off is drawn from the lexical score, never the fused one, and it skips rather
        // than breaks: the fused order no longer follows the lexical one, so a row under the
        // floor says nothing about the rows behind it. A turn only the vector carried has no
        // lexical score to clear.
        if (row.plain < floor && !row.strong) continue;
        const key = dedupeKey(index.messages[row.position]);
        if (key && said.has(key)) continue;
        said.add(key);
        chosen.push(row);
    }
    // A last safety net for the paraphrase. Fusion normally carries a strong turn above the
    // others on its own, but a pool where several rows are also strong can still fill the block
    // first. Measured on a real chat, a question asked in the reader's own words ranked the
    // answering turn seventh by words — and on another question the answering turn passed the
    // gate but sat fourth behind three turns about something else. Without this line both looked
    // the same: an episode the memory had forgotten.
    if (sims && limit > 0) {
        const carried = chosen.some(function (row) { return row.strong; });
        if (!carried) {
            const found = rows.find(function (row) {
                return row.strong && !said.has(dedupeKey(index.messages[row.position]));
            });
            if (found) {
                if (chosen.length >= limit) chosen[chosen.length - 1] = found;
                else chosen.push(found);
            }
        }
    }

    const lines = [];
    let used = 0;
    for (const row of chosen) {
        const message = index.messages[row.position];
        const speaker = message.isUser ? '读者' : (message.name ? message.name : '角色');
        // The sentences that matched, not the head of the turn: a two-thousand-character turn
        // starts with stage direction, and clipping the first 220 characters spent the budget on
        // it while the line that answers the question sat in the middle.
        const prose = message.prose || message.text;
        const picked = bestSentences(prose, prepared.weights, 2);
        let line = '- 第 ' + (row.position + 1) + ' 条（' + speaker + '）：'
            + clip(picked.length ? picked.join(' ') : prose, SNIPPET_CHARS * 2);
        // The turn before the hit is often what the hit is answering: a bare "she passed it over"
        // only makes sense with the line it answers in front of it. It rides on the same line so a
        // reader can still see which turn matched.
        const previous = row.position > 0 ? index.messages[row.position - 1] : null;
        // The neighbour rides along as context, so it has to clear the same bar as the hit: a
        // quote of a removed topic is a quote of a removed topic even when it is not the line
        // that matched.
        const quiet = !previous || !forgotten.length
            || !forgotten.some(function (topic) {
                return String(previous.text || '').indexOf(topic) >= 0;
            });
        if (settings.context !== false && previous && quiet) {
            const before = clip(previous.prose || previous.text, CONTEXT_CHARS);
            if (before) {
                const who = previous.isUser ? '读者' : (previous.name || '角色');
                line += '（上一条 ' + who + '：' + before + '）';
            }
        }
        if (used + line.length + 1 > budget) continue;
        lines.push(line);
        used += line.length + 1;
    }
    return { lines: lines, count: lines.length, chars: used };
}

function clearCache() {
    cache.clear();
    semanticCache = new WeakMap();
}

/**
 * Fills the vector cache for a whole chat, with no question to answer.
 *
 * The request path can afford a fraction of a second, and on this device one batch of eight floors
 * takes more than that — so a chat nobody has asked about yet has no vectors at all, and recall
 * silently runs on words while the page says the model is ready. A pass already reads every floor;
 * when it finishes, the cache can be filled for the questions that come next. Rounds are bounded and
 * yield between them so a long chat cannot hold the event loop.
 */
async function warmRecall(dataRoot, fileName, options) {
    const settings = options || {};
    try {
        if (!semantic.enabled(settings.coreRoot)) return 0;
        const index = indexFor(dataRoot, fileName, settings);
        if (!index || !index.messages.length) return 0;
        const texts = [];
        const seen = new Set();
        // Newest first. The cache has a ceiling and a long chat can exceed it, so the order decides
        // what survives: the turn just written is the one most likely to be asked about, and a pass
        // that fills front-to-back would keep the opening of the chat and drop the end of it.
        for (let position = index.messages.length - 1; position >= 0; position -= 1) {
            for (const text of vectorUnits(index, position)) {
                // Counted without repeats: progress is read back as "how many of these have a
                // vector", so a repeated line would keep the loop alive past the point it finished,
                // spending every round it has and still reporting less than the whole.
                if (seen.has(text)) continue;
                seen.add(text);
                texts.push(text);
            }
        }
        if (!texts.length) return 0;
        // Whatever an earlier run already wrote is loaded before anything is computed. A chat
        // indexed yesterday needs no work here at all — which is what makes the switch affordable.
        store.load(dataRoot, fileName, { coreRoot: settings.coreRoot });
        // Read once per pass: the switch is a preference, not a per-batch decision.
        const throttleFlag = coreOpts.flag(settings.coreRoot, 'chatMemoryWarmThrottle');
        const pauseMs = throttleFlag === false ? 0 : WARM_PAUSE_MS;
        let filled = semantic.cachedCount(texts, { coreRoot: settings.coreRoot });
        // Reported before the first round: a page that polls immediately should read "0 of N", not "unknown", so the size of the job is visible from the start.
        if (typeof settings.onProgress === 'function') settings.onProgress(filled, texts.length);
        // A round that adds nothing ends the pass, because there is usually nothing left to add.
        // One empty round is also what a timeout on a long batch looks like, though, and stopping
        // on the first one ended passes at 90% and asked the reader to press the button again for
        // the last tenth. Two in a row still ends it; a single miss is retried.
        let stalled = 0;
        for (let round = 0; round < WARM_ROUNDS; round += 1) {
            if (filled >= texts.length) break;
            await semantic.embedMany(texts, {
                coreRoot: settings.coreRoot,
                deadlineMs: WARM_ROUND_MS,
                yieldMs: pauseMs,
            });
            const now = semantic.cachedCount(texts, { coreRoot: settings.coreRoot });
            if (now <= filled) {
                stalled += 1;
                if (stalled >= 2) break;
                continue;
            }
            stalled = 0;
            filled = now;
            if (typeof settings.onProgress === 'function') settings.onProgress(filled, texts.length);
            await new Promise(function (resolve) { setTimeout(resolve, WARM_YIELD_MS); });
        }
        // Written before returning. A pass that computes vectors and then loses them on exit is
        // exactly the shape this file exists to prevent.
        store.flush(dataRoot, fileName, { coreRoot: settings.coreRoot, texts: texts });
        store.compact(dataRoot, fileName, { coreRoot: settings.coreRoot });
        // Counted against these sentences, read back from the file. A vector can leave the
        // in-process cache after it reaches disk, and the pass then reported a finished build as
        // 256 of 294 with the bar stuck short of the end: the archive was complete the whole time.
        const written = store.countOf(dataRoot, fileName, texts, { coreRoot: settings.coreRoot });
        return Math.min(texts.length, Math.max(filled, written || 0));
    } catch (error) {
        // Warming is an optimisation for a later turn; a failure here must not surface anywhere.
        return 0;
    }
}

module.exports = {
    CONCEPT_BONUS: CONCEPT_BONUS,
    RRF_K: RRF_K,
    RRF_VECTOR: RRF_VECTOR,
    SEMANTIC_SEAT_SHARE: SEMANTIC_SEAT_SHARE,
    tokenize: tokenize,
    findChatFile: findChatFile,
    indexFor: indexFor,
    // Exported for the tests: whether a paraphrase reaches a turn is the one property of this file
    // that cannot be checked from the snippets alone.
    score: score,
    snippets: snippets,
    prefetchSemantic: prefetchSemantic,
    warmRecall: warmRecall,
    vectorStore: store,
    vectorUnits: vectorUnits,
    clearCache: clearCache,
    TAIL_SKIP: TAIL_SKIP,
    RECENT_SKIP: RECENT_SKIP,
    MIN_MATCHES: MIN_MATCHES,
    SNIPPET_CHARS: SNIPPET_CHARS,
};
