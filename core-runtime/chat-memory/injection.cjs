'use strict';
// The prompt block a generation gets: the live state, the stored summary, the turns that match
// this request, and — when the reaction layer is on — the protocol that asks the model to report
// what changed in its own reply.
//
// The parts do different jobs. The state says what is true now (who is here, who holds the key,
// what was promised); it is model-maintained in the state units when any exist and falls back to
// the rule ledger while a chat has none. The summary keeps the arc, but measured on real chats it
// is about 0.2% of the transcript, so a detail can only be answered from the turns themselves;
// the excerpt part is a local lexical search: no model, no embedding, no network, so it costs
// nothing.
//
// Kept out of mount.cjs so the assembly can be tested without express or a running tavern.

const reader = require('./reader.cjs');
const store = require('./store.cjs');
const retrieval = require('./retrieval.cjs');
const ledger = require('./ledger.cjs');
const state = require('./state.cjs');
const persona = require('./persona.cjs');
const scenes = require('./scenes.cjs');
const temporal = require('./temporal.cjs');
const lore = require('./lore.cjs');
const bridges = require('./bridges.cjs');
const path = require('node:path');

// Shares of the block budget, in reading order: state, stretch, story, evidence.
const EXCERPT_SHARE = 0.35;
const EXCERPT_MAX_CHARS = 1600;
// Five quotes. At three, the excerpt section ran out of seats before it ran out of share.
const EXCERPT_LINES = 5;
const STATE_SHARE = 0.22;
const STATE_MIN_CHARS = 280;
const STATE_MAX_CHARS = 900;
// Below this the block takes more room than it says; the turn runs without it.
const MIN_ROOM_CHARS = 800;
// Used only when the caller cannot tell how much room is left.
const UNKNOWN_ROOM_CHARS = 1200;
// A scene row: time, place, cast, the one change. Two rows, 12% of the block, 500 characters.
const SCENE_SHARE = 0.12;
const SCENE_MIN_CHARS = 120;
const SCENE_MAX_CHARS = 500;
// The cast on stage: name, unresolved threads, recent events. Small on purpose; the entries carry
// the story. Two people, three threads and two events each.
const PERSON_SHARE = 0.12;
const PERSON_MIN_CHARS = 200;
const PERSON_MAX_CHARS = 420;
const PERSON_LIMIT = 2;
const PERSON_OPEN_LIMIT = 3;
const PERSON_EVENT_LIMIT = 2;
// Wrapper tags, temporal notes and separators. Subtracted before the shares, so the block lands
// under the budget rather than at it.
const TAG_OVERHEAD = 120;

// The state protocol appended to the system prompt. Two wordings, picked by the language of the
// last user message; they are mirror images of each other, down to the key names.
const PROTOCOL_ZH = [
    '<state-protocol>',
    '回复结束后，另起一行输出一次状态更新，格式固定为：',
    '<state-update>{"location":"当前地点","time":"当前时间","present":["在场的人"],"items":[{"name":"物品","holder":"持有人名字，只是放在某处则留空"}],"wear":[{"who":"人","outfit":"衣着"}],"promises":[{"text":"约定","when":"时辰"}],"relations":[{"a":"甲","b":"乙","label":"关系"}]}</state-update>',
    '只写这一轮确实发生变化或首次成立的字段，没有变化的整个省略；人名、物品名与剧情里的写法保持一致。',
    '要把某一项清空就写空数组（人都走了、什么都没带）；某个值不再成立就写 null（地点不明）；' +
        '约定已经了结，就照原样再写一遍并加 "done":true；某人退了场，就在 people 里写他的名字加 "left":true。',
    '省略表示没有变化，空数组与 null 表示不再成立——这两件事不要混用。',
    '</state-protocol>',
];

const PROTOCOL_EN = [
    '<state-protocol>',
    'After the reply, output one state update on its own line, in exactly this shape:',
    '<state-update>{"location":"current place","time":"current time","present":["who is there"],"items":[{"name":"item","holder":"name of the person holding it; empty when it just lies somewhere"}],"wear":[{"who":"person","outfit":"what they wear"}],"promises":[{"text":"what was promised","when":"when"}],"relations":[{"a":"one","b":"the other","label":"what a is to b"}]}</state-update>',
    'Include only the fields that actually changed or first became true this turn; omit the rest. Spell names the way the story spells them.',
    'To clear something, send an empty array (everybody left, nothing is carried); to retire a value, send null (the place is unknown).',
    'A promise that was kept, broken or given up is repeated word for word with "done":true; a person who left the story goes in people with "left":true.',
    'Omission means "unchanged"; an empty array or null means "no longer true". Do not mix the two.',
    '</state-protocol>',
];
// The Chinese block, for callers that read the constant directly.
const PROTOCOL_BLOCK = PROTOCOL_ZH.join('\n');

// Memoized on the index object: a new index (file changed) computes a new ledger.
const stateCache = new WeakMap();

function ruleStateFor(dataRoot, fileName, characterId) {
    const index = retrieval.indexFor(dataRoot, fileName, { characterId: characterId });
    if (!index) return null;
    const cached = stateCache.get(index);
    if (cached) return cached;
    const state = ledger.extract(index.messages);
    stateCache.set(index, state);
    return state;
}

/** The newest user turn is what the reader is asking about; its tail is the query. */
/** The highest floor the archive mentions, used to place a row on the earlier-later axis. */
function highestFloor(memory) {
    if (!memory) return 0;
    let top = 0;
    const lists = [memory.scenes, memory.entries, memory.events];
    for (const list of lists) {
        if (!Array.isArray(list)) continue;
        for (const row of list) {
            if (!row) continue;
            const value = typeof row.to === 'number' ? row.to : row.from;
            if (typeof value === 'number' && value > top) top = value;
        }
    }
    return top;
}

function lastUserText(messages) {
    if (!Array.isArray(messages)) return '';
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index];
        if (!message || message.role !== 'user') continue;
        const text = typeof message.content === 'string'
            ? message.content
            : Array.isArray(message.content)
                ? message.content.map(function (part) {
                    return part && part.text ? part.text : '';
                }).join('')
                : '';
        if (text.trim()) return text.slice(-400);
    }
    return '';
}

/**
 * The state block: model-maintained units when the chat has them, the rule ledger otherwise.
 * Both render the same shape; mixing sources would let a stale rule line contradict a fresh
 * unit, so the units win whole once they exist.
 *
 * Traits ride on the person lines: the entries already record who fears thunder, and a trait is
 * the one thing a scene question rarely asks for by name, so it would otherwise never score.
 */
/** Names the chat already uses for the people on stage, so a query can carry them too. */
function aliasesOf(memory, people) {
    if (!memory || !Array.isArray(memory.attributes) || !people || !people.length) return [];
    const wanted = new Set(people);
    const out = [];
    for (const row of memory.attributes) {
        if (!row || row.to !== null) continue;
        if (['别名', '昵称', '称呼'].indexOf(row.predicate) < 0) continue;
        if (!wanted.has(row.subject)) continue;
        const value = String(row.value || '').trim();
        if (value && out.indexOf(value) < 0) out.push(value);
    }
    return out;
}

function stateBlockFor(dataRoot, fileName, entries, budgetChars, characterId) {
    const row = reader.findChatRow(dataRoot, fileName, characterId);
        // Watermark + 1, or 0. Read once and passed to both state paths, so they agree on the age.
        let atFloor = 0;
    try {
        // readState takes the memory root; this function is given its parent.
        const seen = row ? store.readState(reader.memoryDir(dataRoot), row) : null;
        if (seen && typeof seen.lastIndex === 'number' && seen.lastIndex >= 0) atFloor = seen.lastIndex + 1;
    } catch (error) { atFloor = 0; }
    if (row) {
        // The units live under the memory directory, next to the sidecars — the data root is
        // one level above them.
        const units = state.readUnits(reader.memoryDir(dataRoot), row);
        const view = state.activeView(units.units);
        if (!state.isEmptyView(view)) {
            const names = view.people.map(function (person) { return person.name; });
            const traits = persona.traits(entries, names);
            const rendered = state.renderView(view, budgetChars || STATE_MAX_CHARS, traits, atFloor);
            if (rendered) return { block: rendered, source: 'units', view: view };
        }
    }
    const rendered = ledger.render(
        ruleStateFor(dataRoot, fileName, characterId),
        budgetChars || STATE_MAX_CHARS,
        atFloor,
    );
    return rendered ? { block: rendered, source: 'rules', view: null } : { block: '', source: null, view: null };
}

/**
 * What the next turn is about: the cast on stage and the place. Used by entry selection and by
 * the excerpt query.
 */
function focusOf(stateView, ruleLedger) {
    if (stateView) {
        // The units view holds objects and { text }; the ledger view holds strings. The ranking
        // reads strings, so both shapes are reduced to names here.
        const people = [];
        const add = function (row) {
            const name = typeof row === 'string' ? row : (row && row.name);
            const clean = typeof name === 'string' ? name.trim() : '';
            if (clean && people.indexOf(clean) < 0) people.push(clean);
        };
        (Array.isArray(stateView.present) ? stateView.present : []).forEach(add);
        (Array.isArray(stateView.people) ? stateView.people : []).forEach(add);
        const where = stateView.location;
        return {
            people: people,
            place: typeof where === 'string' ? where : ((where && where.text) || ''),
        };
    }
    if (ruleLedger) {
        return { people: Array.isArray(ruleLedger.present) ? ruleLedger.present.slice() : [], place: '' };
    }
    return { people: [], place: '' };
}

/**
 * Builds the block for one request. Returns an empty block when there is nothing to say, or —
 * with the reaction layer on — the protocol alone, so a chat with no memory yet still starts
 * collecting state from its first turns.
 */
/** Which protocol to send: the one written in the language of the message being answered. */
function protocolFor(text) {
    return /[\u4e00-\u9fff]/.test(String(text || '')) ? PROTOCOL_ZH : PROTOCOL_EN;
}

/**
 * The block is assembled from four sections that are written by different code paths, so the same
 * sentence can land twice: a promise shows up as the promise row of the state block and again as an entry
 * with its association tag. Dropping the second copy is free accuracy — the model reads one line
 * instead of two — and it is done here, over the finished block, because that is the only place
 * all four sections exist side by side.
 *
 * Only rows that are wholly contained in, or all but identical to, an earlier row are removed; a
 * longer entry that merely mentions the same fact keeps its own line, and the tags that carry the
 * structure are short enough to be exempt.
 */
const DEDUPE_MIN_CHARS = 12;

function blockBody(line) {
    return String(line)
        .replace(/^- /, '')
        .replace(/^[\u4e00-\u9fff]{0,6}：/, '')
        .replace(/（[^）]*）/g, '')
        .replace(/\[[^\]]*\]/g, '')
        .replace(/[\s，。、；：！？"'“”‘’()（）…—\-]/g, '');
}

/**
 * The cast on stage: name, unresolved threads from the last stretch, recent events.
 *
 * Threads are read from the archive instead of scored against the line: a line like "she feels
 * guilty about last time" names nobody, and every open thread about her matches her name equally.
 * The person with the most open threads comes first.
 */
function personCardFor(memory, people, budgetChars) {
    if (!memory) return '';
    const openOf = function (name) {
        return (memory.entries || [])
            .filter(function (row) {
                return row && !row.retired && row.kind === 'open'
                    && (row.tags || []).indexOf(name) >= 0;
            })
            .sort(function (a, b) { return (b.to || 0) - (a.to || 0); });
    };
    const names = Array.from(new Set((Array.isArray(people) ? people : [])
        .map(function (name) { return String(name || '').trim(); })
        .filter(function (name) { return name.length > 1; })))
    // Ordered by open threads, most first.
        .sort(function (a, b) { return openOf(b).length - openOf(a).length; })
        .slice(0, PERSON_LIMIT);
    if (!names.length) return '';
    // A thread tagged with two people is printed once, under the first of them.
    const used = new Set();
    // Each person gets an equal slice; the floor is 90 characters.
    const perPerson = Math.max(90, Math.floor(budgetChars / names.length));
    const blocks = [];
    names.forEach(function (name) {
        const rows = [];
        let spent = name.length;
        const add = function (label, row) {
            const text = String(row.text || '').trim();
            if (!text || used.has(row.id)) return false;
            const line = '- ' + label + text;
            if (spent + line.length > perPerson) return false;
            used.add(row.id);
            spent += line.length + 1;
            rows.push(line);
            return true;
        };
        const events = (memory.events || [])
            .filter(function (row) {
                return row && (row.who || []).indexOf(name) >= 0;
            })
            .sort(function (a, b) {
                return (b.to || b.from || 0) - (a.to || a.from || 0);
            });
        const open = openOf(name);
        let opens = 0;
        for (let i = 0; i < open.length && opens < PERSON_OPEN_LIMIT; i += 1) {
            if (add('还没解决：', open[i])) opens += 1;
        }
        let shown = 0;
        for (let i = 0; i < events.length && shown < PERSON_EVENT_LIMIT; i += 1) {
            if (add('最近发生：', events[i])) shown += 1;
        }
        if (!rows.length) return;
        blocks.push([name].concat(rows).join('\n'));
    });
    if (!blocks.length) return '';
    const card = '<focus>\n' + blocks.join('\n') + '\n</focus>';
    // Rows are added only while they fit their slice; the 15% covers names and line separators.
    return card.length <= budgetChars * 1.15 ? card : '';
}

function dedupeBlock(block) {
    if (!block) return block;
    const lines = String(block).split('\n');
    // Shingle index: two rows sharing sixteen consecutive characters are treated as the same
    // sentence. Whole-row comparison is quadratic in the number of lines.
    const SHINGLE = 16;
    // Coverage ratio above which a row counts as already said. A short entry inside a long
    // promise line is 100%; two entries that only share an opening clause stay below it.
    const COVERED = 0.8;
    const seen = new Set();
    const kept = [];
    const shinglesOf = function (body) {
        if (body.length <= SHINGLE) return [body];
        const out = [];
        for (let i = 0; i + SHINGLE <= body.length; i += 1) out.push(body.slice(i, i + SHINGLE));
        return out;
    };
    for (const line of lines) {
        const body = blockBody(line);
        if (body.length >= DEDUPE_MIN_CHARS) {
            const shingles = shinglesOf(body);
            let hits = 0;
            for (let i = 0; i < shingles.length; i += 1) {
                if (seen.has(shingles[i])) hits += 1;
            }
            if (hits >= shingles.length * COVERED) continue;
            for (let i = 0; i < shingles.length; i += 1) seen.add(shingles[i]);
        }
        kept.push(line);
    }
    return kept.join('\n');
}

/**
 * The exact string the excerpt search will use as a question.
 *
 * Both the synchronous build and the vector prefetch have to agree on it — a prefetch keyed on
 * a different slice of the message would warm a cache nothing reads, which looks exactly like
 * "vectors make no difference".
 */
function recallQueryOf(messages, memory) {
    const raw = String(lastUserText(messages) || '').slice(-400);
    if (!memory || !raw) return raw;
    // The line usually names its subject the way this chat names them — a title, a nickname — and
    // the turn that answers it may use the plain name. Adding the resolved names to the query is
    // what lets the two meet; it is the same table the card resolves with, so the query and the
    // card cannot disagree about who was meant.
    let named = [];
    try {
        named = reader.peopleInLine(memory, raw);
    } catch (error) {
        named = [];
    }
    if (!named.length) return raw;
    return raw + ' ' + named.join(' ');
}

/**
 * Warm the vector half of the excerpt search for the question this request is about to ask.
 *
 * Called from the async request handler before `buildBlock`. Failures are swallowed; the excerpt
 * search then runs on the lexical index alone.
 */
async function prefetchRecall(options) {
    const dataRoot = options && options.dataRoot;
    const fileName = options && options.fileName;
    if (!dataRoot || !fileName) return null;
    let bridges = [];
    let memory = null;
    try {
        memory = reader.readMemory(dataRoot, fileName, options.characterId);
        bridges = memory && Array.isArray(memory.bridges) ? memory.bridges : [];
    } catch (error) {
        bridges = [];
    }
    // Read first: the query carries the names the chat uses, and those come from the archive.
    const query = recallQueryOf(options.messages, memory);
    if (!query) return null;
    return retrieval.prefetchSemantic(dataRoot, fileName, query, {
        bridges: bridges,
        coreRoot: options.coreRoot,
        semanticDeadlineMs: options.semanticDeadlineMs,
    });
}

function buildBlock(options) {
    const dataRoot = options.dataRoot;
    const fileName = options.fileName;
    if (!dataRoot || !fileName) return { block: '', chars: 0, excerpts: 0, summary: false };

    const reaction = options.reaction === true;
        // Budget order: the console's chatMemoryBudget setting, then the window share, then the
        // default. The value covers memory content only: the state protocol is fixed-length
        // instruction text, and a budget rations history, not the instructions the feature runs on.
    const configured = typeof options.budgetChars === 'number' && options.budgetChars > 0
        ? Math.min(Math.max(Math.floor(options.budgetChars), 200), 8000)
        : 0;
        // What the prompt has left after the history. This block is the last thing that can still
        // push a full chat over the window, so an unknown size falls back to UNKNOWN_ROOM_CHARS.
    const room = typeof options.roomChars === 'number' ? options.roomChars : UNKNOWN_ROOM_CHARS;
    // Below MIN_ROOM_CHARS one heading and half a sentence fit; the block is left out instead.
    if (room < MIN_ROOM_CHARS) return { block: '', chars: 0, excerpts: 0, summary: false, cramped: true };
    const query = lastUserText(options.messages);
    const note = /[\u4e00-\u9fff]/.test(String(query || ''))
        ? '<memory-note>以下是你记得的事，不是对方说的话；不要复述。当前时间、地点、在场人物和事件进展以最新对话为准；旧场景与旧状态只用于回答过去。</memory-note>'
        : '<memory-note>What you remember, not the other side\'s words; do not repeat. Latest messages decide the present time, place, people and events; old scenes and states only answer questions about the past.</memory-note>';
    const budgetCap = Math.min(
        configured
            || reader.budgetFromPromptTokens(options.promptTokens)
            || reader.DEFAULT_BUDGET_CHARS,
        room,
    );
    // The temporal note belongs to the same ceiling as the memory it explains.
    const budget = Math.max(0, budgetCap - note.length);
    // Each section floor shrinks with the budget, so the three never add up past it.
    const clamp = function (value, low, high) { return Math.min(Math.max(Math.floor(value), low), high); };
    const floorFor = function (share, low) { return Math.min(low, Math.floor(budget * share)); };
    const stateBudget = clamp(budget * STATE_SHARE, floorFor(0.35, STATE_MIN_CHARS), STATE_MAX_CHARS);
    const sceneBudget = clamp(budget * SCENE_SHARE, floorFor(0.18, SCENE_MIN_CHARS), SCENE_MAX_CHARS);
    // A fixed share, so a chat with no relevant turn cannot push the summary out.
    const excerptBudget = Math.min(EXCERPT_MAX_CHARS, Math.floor(budget * EXCERPT_SHARE));
    // Two chats can share a file name; the character id keeps their archives apart.
    const characterId = typeof options.characterId === 'string' ? options.characterId : '';
    let memory = reader.readMemory(dataRoot, fileName, characterId);
    const statePart = stateBlockFor(
        dataRoot, fileName, memory ? memory.entries : [], stateBudget, characterId,
    );
    const stateBlock = statePart.block;
    const focus = focusOf(
        statePart.view,
        statePart.view ? null : ruleStateFor(dataRoot, fileName, characterId),
    );
    // The card's world book carries the names it uses for its people. Those are folded into the
    // alias table so a line addressed to a title reaches the person it names.
    if (memory && characterId) {
        // Matched against people and the cast, not the whole tag vocabulary.
        const cast = lore.knownPeople(memory, focus.people);
        const learned = cast.length
            ? lore.aliasesFor(path.dirname(dataRoot), characterId, cast).pairs
            : [];
        if (learned.length) {
            memory = Object.assign({}, memory, {
                bridges: bridges.merge(memory.bridges, learned.map(function (pair) {
                    // The pair travels as a plain list from the world book; the archive stores the
                    // two sides as named fields.
                    return { a: pair[0], b: pair[1] };
                })),
            });
        }
    }
    // The excerpt query carries the cast, the names the chat uses for them and the place: a
    // reader's line is often a bare stage direction or an action, and searching for those words
    // finds nothing about the people in the scene.
    const aliases = aliasesOf(memory, focus.people);
    // A time word in the line names a window, and the archive can tell where that window is.
    // Both halves of the block then favour the same stretch, so a question about yesterday does
    // not get answered with a fact from the first week.
    const timeCue = temporal.bias(
        temporal.parse(query),
        memory ? memory.scenes : [],
        highestFloor(memory),
    );
        // The reader's own words. The cast goes in separately as `people`: every turn mentions the
        // cast, and prepending the names would rank by who is on stage rather than by what was asked.
    const recallQuery = recallQueryOf(options.messages, memory);
    const recalled = recallQuery
        ? retrieval.snippets(dataRoot, fileName, recallQuery, {
            budgetChars: excerptBudget,
            limit: EXCERPT_LINES,
            people: focus.people,
            place: focus.place,
            bridges: memory ? memory.bridges : [],
            timeBias: timeCue.at,
            characterId: characterId,
            // The topics the reader asked to forget: the archive stopped saying them, and the
            // verbatim half of the block has to stop quoting them too.
            forgotten: (memory && Array.isArray(memory.forgotten) ? memory.forgotten : [])
                .map(function (row) { return row && row.topic ? row.topic : ''; })
                .filter(Boolean),
        })
        : { lines: [], count: 0, chars: 0 };
    const sceneBlock = memory
        ? scenes.render(memory.scenes, 3, sceneBudget)
        : '';
    // Records which stored rows the prompt used; the caller reinforces them afterwards.
    const sink = { entries: [], events: [], hits: [], eventHits: [] };
    // Built per turn: anchors are what the line names, the rest is reached through the rows'
    // links. The ids go back to the caller to keep the conversation's map warm.
    const network = reader.buildNetwork(memory, query, {
        focus: focus,
        hot: options.hot || {},
        timeBias: timeCue.at,
        // What the slots say is in somebody's hands right now: an object is a link between rows
        // that never name the same person. The people and relation slots travel too — they are
        // what a named person's sheet is folded from, and the network is built here, once.
        slots: statePart.view
            ? {
                items: statePart.view.items,
                people: statePart.view.people,
                relations: statePart.view.relations,
            }
            : null,
    });
    // The cast's share is taken off the top, before entries.
    const personBudget = Math.min(
        PERSON_MAX_CHARS,
        Math.max(PERSON_MIN_CHARS, Math.floor(budget * PERSON_SHARE)),
    );
    // The cast plus whoever the line names outright, including people who have left.
    const namedInLine = memory ? reader.peopleInLine(memory, query) : [];
    const cardNames = (focus && Array.isArray(focus.people) ? focus.people : []).concat(namedInLine);
    const personText = personCardFor(memory, cardNames, personBudget);
    // A name with no archive row gets one line from the card's book (220 characters at most),
    // keyed off the line naming them.
    let bookText = '';
    if (characterId && memory) {
        // Candidates are names this chat has put on stage that the line carries.
        const thin = lore.knownPeople(memory, focus && focus.people).find(function (name) {
            if (query.indexOf(name) < 0) return false;
            const hasAttribute = (memory.attributes || []).some(function (row) {
                return String(row.subject || '') === name;
            });
            const hasRow = (memory.entries || []).some(function (row) {
                return (row.tags || []).indexOf(name) >= 0;
            });
            return !hasAttribute && !hasRow;
        });
        if (thin) {
            const excerpt = lore.excerptFor(path.dirname(dataRoot), characterId, thin, 220);
            if (excerpt) bookText = '<memory-book>\n' + thin + '：' + excerpt + '\n</memory-book>';
        }
    }

    const memoryBlock = reader.composeBlock(
        memory,
        // The book line is part of the block, so its length comes off the same budget.
        Math.max(
            budget - recalled.chars - stateBlock.length - sceneBlock.length - TAG_OVERHEAD
                - personText.length - bookText.length,
            Math.min(240, Math.floor(budget * 0.3)),
        ),
        query,
        focus,
        sink,
        network,
        { bridges: memory ? memory.bridges : [], timeBias: timeCue.at },
    );

    const stateText = stateBlock || '';
    const sceneText = sceneBlock || '';
    const memoryText = memoryBlock || '';
    const excerptText = recalled.lines.length
        ? '<memory-excerpts>\n' + recalled.lines.join('\n') + '\n</memory-excerpts>'
        : '';
    const reactionText = reaction ? protocolFor(query).join('\n') : '';
    const parts = [stateText, sceneText, personText, bookText, memoryText, excerptText, reactionText]
        .filter(Boolean);
    const inner = dedupeBlock(parts.join('\n'));
    // Old places and dates describe the past; the newest messages decide the present.
    const header = inner ? note : '';
    const block = inner ? header + '\n' + inner : '';
    const size = function (text) { return text ? text.length : 0; };
    return {
        block: block,
        chars: block.length,
        // Per-section spend, for the injection trace.
        sections: [
            { name: 'note', chars: size(header) },
            { name: 'state', chars: size(stateText) },
            { name: 'scene', chars: size(sceneText) },
            { name: 'focus', chars: size(personText) },
            { name: 'memory', chars: size(memoryText) },
            { name: 'excerpts', chars: size(excerptText) },
            { name: 'reaction', chars: size(reactionText) },
        ],
        // The ceiling this block was assembled against. The page cannot recompute it: it depends
        // on the prompt window of a turn that has already run.
        budget: budgetCap,
        excerpts: recalled.lines.length,
        summary: Boolean(memoryBlock),
        scenes: Boolean(sceneBlock),
        state: Boolean(stateBlock),
        stateSource: statePart.source,
        reaction: reaction,
        injectedEntries: sink.entries,
        injectedEvents: sink.events,
        // The same rows with their text attached, for the injection trace. The id lists above
        // stay plain strings because the heat bookkeeping consumes them.
        injectedHits: sink.hits,
        injectedEventHits: sink.eventHits,
        networkAnchors: network.anchors,
        // The time cue the parse produced, for the injection trace.
        timeCue: timeCue.note,
        networkNodes: network.nodes.map(function (node) {
            return { id: node.id, depth: node.depth, score: node.score };
        }),
    };
}

module.exports = {
    protocolFor: protocolFor,
    buildBlock: buildBlock,
    prefetchRecall: prefetchRecall,
    recallQueryOf: recallQueryOf,
    lastUserText: lastUserText,
    ruleStateFor: ruleStateFor,
    focusOf: focusOf,
    PROTOCOL_BLOCK: PROTOCOL_BLOCK,
    PROTOCOL_ZH: PROTOCOL_ZH,
    PROTOCOL_EN: PROTOCOL_EN,
    EXCERPT_MAX_CHARS: EXCERPT_MAX_CHARS,
    STATE_MAX_CHARS: STATE_MAX_CHARS,
};
