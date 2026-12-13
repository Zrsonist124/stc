'use strict';
// Turns a chat's sidecar into the block that goes into the prompt. Kept apart from the router so the
// selection and the budget can be tested without booting express or the tavern.

const fs = require('node:fs');
const path = require('node:path');
const factsModule = require('./facts.cjs');
const lexicon = require('./lexicon.cjs');
const bridges = require('./bridges.cjs');
const story = require('./narrative.cjs');

const DEFAULT_BUDGET_CHARS = 2400;
// A safety stop, not the real limit: entries are cut by the character budget below. The old
// fixed 24 left half the measured budget unused on a real chat (1002 chars against 2000).
const MAX_ENTRIES = 160;
const MAX_OPEN = 6;
const MAX_ARCS_IN_BLOCK = 2;
// A row is marked as standing in the past once the archive has moved on this far past it. Four
// characters on the old rows only: a reader asking "where does he live now" gets two rows that
// contradict each other, and without a mark the model has no way to prefer either.
const STALE_FLOORS = 100;
const MAX_EVENTS_IN_BLOCK = 2;
const MAX_EVENT_CHARS = 180;
const MAX_ENTRY_CHARS = 300;
// A turn that asks why, what came of it, or what happened next is the one a summary cannot
// answer: the digest keeps outcomes, not the turning point that produced them.
const CAUSAL_MARKERS = ['为什么', '为何', '怎么', '原因', '缘故', '后来', '结果', '因此', '于是', '因为', '凭什么', '怎么会'];

function memoryDir(dataRoot) {
    return path.join(dataRoot, 'stctrl-chat-memory');
}

function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        return null;
    }
}

/**
 * Parsed-JSON cache keyed by path. One generation opens index.json three times (chat row, memory
 * file, memory read) and the memory sidecar twice, and on a long chat that is several hundred
 * kilobytes of parsing per turn. Validity is mtime plus size: any rewrite moves one of them, and
 * a hit only skips work — it never returns something the file no longer says. Callers must treat
 * the result as read-only, which is what every reader in this module already does.
 */
const jsonCache = new Map();
const JSON_CACHE_LIMIT = 64;

function readJsonCached(file) {
    let stat;
    try {
        stat = fs.statSync(file);
    } catch (e) {
        jsonCache.delete(file);
        return null;
    }
    const cached = jsonCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.value;
    const value = readJson(file);
    if (jsonCache.size >= JSON_CACHE_LIMIT) jsonCache.clear();
    jsonCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, value: value });
    return value;
}

/** The chat id the tavern passes is a file name; the index knows which sidecar belongs to it. */
/**
 * The sidecar for one chat, located by the index first and by the directory second.
 *
 * The index is written by the core and can lag what is on disk: a backup taken mid-write, a chat
 * consolidated before the index was rewritten, a restore that put the memory files back without
 * their index. Treating the index as the only truth made seven of eight chats on a real archive
 * read as "no memory" — the block still carried excerpts, so nothing looked broken, the rows just
 * quietly stopped appearing. Each sidecar names its own chat, so the directory can answer too.
 */
function sameChatRef(row, wanted, characterId) {
    if (!row) return false;
    const named = row.chatId === wanted || row.fileName === wanted || row.chatId + '.jsonl' === wanted;
    if (!named) return false;
    if (!characterId) return true;
    // A row written before characterId was recorded on the index cannot be ruled out.
    return !row.characterId || row.characterId === characterId;
}

/** Two characters can own a chat of the same name; a caller without the scope gets no answer. */
function nameIsShared(rows, wanted) {
    const people = new Set();
    rows.forEach(function (row) {
        if (sameChatRef(row, wanted, '')) people.add(row.characterId || '');
    });
    return people.size > 1;
}

function findMemoryFile(dataRoot, chatIdOrFile, characterId) {
    const wanted = String(chatIdOrFile || '').trim();
    if (!wanted) return null;
    const directory = memoryDir(dataRoot);
    const index = readJsonCached(path.join(directory, 'index.json'));
    const rows = index && Array.isArray(index.chats) ? index.chats : [];
    // Without a scope, a name two characters share is not answerable: guessing means the other
    // character's memory rides along with this chat's turn. Checked before the index match, or the
    // first row would answer and the ambiguity would never be seen.
    if (!characterId && nameIsShared(rows, wanted)) return null;
    const match = rows.find(function (row) { return sameChatRef(row, wanted, characterId); });
    if (match && match.key) {
        const file = path.join(directory, 'memory', match.key + '.memory.json');
        if (fs.existsSync(file)) return file;
    }
    return scanForMemoryFile(directory, wanted, characterId);
}

/** The fallback: walk the sidecars and read the name each one carries. */
function scanForMemoryFile(directory, wanted, characterId) {
    const root = path.join(directory, 'memory');
    let names;
    try {
        names = fs.readdirSync(root);
    } catch (error) {
        return null;
    }
    const bare = wanted.replace(/\.jsonl$/, '');
    let fallback = null;
    let renamed = null;
    let renamedCount = 0;
    for (const name of names) {
        if (!name.endsWith('.memory.json')) continue;
        const file = path.join(root, name);
        const stored = readJsonCached(file);
        if (!stored) continue;
        const chatId = String(stored.chatId || '');
        const fileName = String(stored.fileName || '').replace(/\.jsonl$/, '');
        if (!(chatId === wanted || chatId === bare || fileName === bare)) continue;
        const owner = String(stored.characterId || '');
        if (characterId && owner && owner !== characterId) {
            // The chat file is the one asked for but the archive names another character: the
            // reader renamed the card. Held apart from the ordinary fallback so a second such
            // row makes the answer ambiguous instead of picking one.
            renamed = file;
            renamedCount += 1;
            continue;
        }
        if (characterId || !owner) return file;
        if (fallback) return null;
        fallback = file;
    }
    return fallback || (renamedCount === 1 ? renamed : null);
}

/**
 * The assembled memory for one chat, cached as the same object across requests. The graph built
 * from it (buildNetwork) is cached by object identity, so handing out a fresh wrapper every turn
 * silently disabled that cache and rebuilt every posting list per generation — the rewrite was
 * measurably slower than the scan it replaced until this cache existed.
 *
 * Readers treat the result as read-only; the writers (consolidation, reinforcement) go through
 * store.cjs, which re-reads the file itself and never mutates this object.
 */
const memoryCache = new Map();
// Four, not thirty-two: each entry pins a whole sidecar plus the posting lists built from it
// (roughly 1 MB for a 300-row chat, 4 MB at 2500 rows), and the WeakMap graph cache cannot free
// one while this map still holds the object. A reader works on one or two chats at a time.
const MEMORY_CACHE_LIMIT = 4;

function readMemory(dataRoot, chatIdOrFile, characterId) {
    const file = findMemoryFile(dataRoot, chatIdOrFile, characterId);
    if (!file) return null;
    let stat;
    try {
        stat = fs.statSync(file);
    } catch (e) {
        return null;
    }
    const cached = memoryCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        // Least-recently-used ordering: re-insert so the chat in use stays at the tail.
        memoryCache.delete(file);
        memoryCache.set(file, cached);
        return cached.memory;
    }
    const stored = readJsonCached(file);
    if (!stored) return null;
    const memory = {
        digest: typeof stored.digest === 'string' ? stored.digest : '',
        entries: Array.isArray(stored.entries) ? stored.entries : [],
        // Arcs live in the same sidecar; dropping them here would leave composeBlock's arc
        // branch dead in production while the composeBlock-level tests still pass.
        arcs: Array.isArray(stored.arcs) ? stored.arcs : [],
        // Events carry the turning point and its cause; the digest keeps only the outcome.
        events: Array.isArray(stored.events) ? stored.events : [],
        // Scenes carry when, where and who per stretch; attributes carry one subject's current
        // value with the floors it held for. Both are richer than a sentence and cost nothing.
        scenes: Array.isArray(stored.scenes) ? stored.scenes : [],
        attributes: Array.isArray(stored.attributes) ? stored.attributes : [],
        // The equivalences this chat uses, learned during consolidation. Empty on an archive
        // written before they existed, and every reader below treats empty as "nothing learned".
        bridges: Array.isArray(stored.bridges) ? stored.bridges : [],
    };
    if (memoryCache.size >= MEMORY_CACHE_LIMIT) {
        const oldest = memoryCache.keys().next();
        if (!oldest.done) memoryCache.delete(oldest.value);
    }
    memoryCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, memory: memory });
    return memory;
}

/** The index row for a chat, so callers can reach the per-chat stores keyed by hash. */
function findChatRow(dataRoot, chatIdOrFile, characterId) {
    const wanted = String(chatIdOrFile || '').trim();
    if (!wanted) return null;
    const directory = memoryDir(dataRoot);
    const index = readJsonCached(path.join(directory, 'index.json'));
    const rows = index && Array.isArray(index.chats) ? index.chats : [];
    const match = rows.find(function (row) { return sameChatRef(row, wanted, characterId); });
    if (!match && !characterId && nameIsShared(rows, wanted)) return null;
    if (match && match.key) return match;
    // A character renamed in the tavern answers under its new avatar name while its archive was
    // written under the old one, and the file both name is the same file. When exactly one row
    // carries it, that row is this chat's archive: a rename is not a new story. Two rows is what
    // this must not decide — two characters can own chats of the same name.
    const sameFile = rows.filter(function (row) { return sameChatRef(row, wanted, ''); });
    return sameFile.length === 1 && sameFile[0].key ? sameFile[0] : null;
}

/**
 * The prompt block. The arcs carry what the digest has already moved past, the digest carries the
 * present stretch, the entries carry the durable details; an entry that does not fit is dropped
 * whole, because half a sentence of memory is worse than none.
 *
 * With a query, entries are picked by word overlap instead of pure recency: a trait or injury
 * recorded early has no slot to live in and would fall out of the tail window even though the
 * current turn is asking exactly about it. Unmatched entries still fill the remaining window,
 * so a chat with no overlap behaves exactly as before.
 */
function noteHit(sink, bucket, row, kind) {
    if (!sink || !Array.isArray(sink[bucket])) return;
    sink[bucket].push({
        id: row.id,
        kind: kind,
        text: clipLine(row.text || '', 90),
        cues: Array.isArray(row.cues) ? row.cues.slice(0, 6) : [],
    });
}

function composeBlock(memory, budgetChars, query, focus, sink, network, options) {
    if (!memory) return '';
    // The temporary network built for this utterance, when the caller built one: rows then come
    // from the relation web instead of a flat top-K, and an expanded row says how it got here.
    const netRows = network && Array.isArray(network.nodes) && network.nodes.length ? network.nodes : null;
    const netByKind = function (kind) {
        if (!netRows) return null;
        return netRows.filter(function (node) { return node.kind === kind; });
    };
    // An expanded row says how it entered the prompt; an anchor stays silent because the word
    // overlap already explains it.
    // Anything that arrived by association says how, whatever depth it sits at: a row pulled in by
    // the name the reader typed is a lift too, and it now sits with the anchors. The second hop
    // says so as well, because a row two links from the question is weaker evidence than one link
    // from it and the model should read it that way.
    const liftTag = function (node) {
        if (!node || !node.via) return '';
        return (node.depth >= 2 ? '（远联想：' : '（联想：') + node.via + '）';
    };
    const budget = typeof budgetChars === 'number' && budgetChars > 0 ? budgetChars : DEFAULT_BUDGET_CHARS;
    const lines = [];
    // A fact already stated in another section is not worth the tokens twice. The state block and
    // the entry list regularly carry the same sentence word for word: a promise appears under
    // as the promise row and again as an entry with an association attached, and the reader pays for both. Only a row
    // wholly contained in, or all but identical to, one already emitted is dropped; a longer entry
    // that merely mentions the same fact still gets its own line.
    const bodies = [];
    const bodyOf = function (line) {
        return String(line)
            .replace(/^- /, '')
            .replace(/^[\u4e00-\u9fff]{0,6}：/, '')
            .replace(/（[^）]*）/g, '')
            .replace(/\[[^\]]*\]/g, '')
            .replace(/[\s，。、；：！？"'“”‘’()（）…—\-]/g, '');
    };
    const alreadySaid = function (body) {
        if (body.length < 12) return false;
        for (let i = 0; i < bodies.length; i += 1) {
            const seen = bodies[i];
            if (seen === body) return true;
            if (seen.indexOf(body) >= 0) return true;
            if (body.indexOf(seen) >= 0 && seen.length >= body.length * 0.85) return true;
        }
        return false;
    };
    let used = 0;
    // What the sections before the rows may spend. The people sheets, the events, the attributes
    // and the digest are all pushed before any row is, and each is worth having — but on a small
    // block they add up to more than the whole thing, and the rows are what answers the line in
    // hand. Measured on a real archive: a two-hundred-and-eighty-six character block went
    // entirely to sheets, events, attributes and the digest, and not one row got in.
    let ceiling = budget - Math.min(140, Math.floor(budget * 0.4));
    function push(line) {
        if (used + line.length + 1 > ceiling) return false;
        const body = bodyOf(line);
        if (alreadySaid(body)) return false;
        lines.push(line);
        bodies.push(body);
        used += line.length + 1;
        return true;
    }
    // The people the line named, one folded line each. Their room is taken out of the narrative's
    // share rather than out of whatever is left: a name the reader typed is the question, and the
    // story of the last two hundred floors is the backdrop to it. Left to compete, the digest —
    // which may take twelve hundred characters — takes the room first and the answer to a name
    // falls off the end of the budget.
    const sheetLines = network && Array.isArray(network.people)
        ? network.people.map(function (sheet) { return '- ' + sheet; })
        : [];
    let sheetChars = 0;
    for (const line of sheetLines) sheetChars += line.length + 1;
    // The narrative gets a share, not the whole block. A digest is up to 1200 characters and the
    // entries are the part that answers a detail question; letting the story run until the budget
    // ends was the reason a long chat's block held mostly summary.
    //
    // The share is also capped by what is left after reserving room for a couple of rows. Without
    // that reservation the summary's own floor (200 characters) is larger than a small block, so
    // a chat on a small context window got a block that was one paragraph of digest and no rows
    // at all — measured at 3 rows in 46 on a real archive once the budget dropped to 800.
    const reserveForRows = Math.min(120, Math.floor(budget * 0.4));
    const narrativeCap = Math.max(80, Math.min(
        Math.floor(budget * 0.45) - sheetChars,
        budget - reserveForRows,
    ));
    let narrative = 0;
    const pushNarrative = function (line) {
        if (narrative + line.length > narrativeCap && narrative > 0) return false;
        if (!push(line)) return false;
        narrative += line.length + 1;
        return true;
    };
    // Tags double as category labels in real sidecars, and a category word in the name slot reads
    // as a character, so those are filtered out of every label in this block.
    const CATEGORY_TAGS = new Set([
        'person', 'people', 'character', 'characters', 'event', 'events', 'plan', 'detail',
        'item', 'items', 'object', 'objects', 'scene', 'scenes',
        'relation', 'relations', 'relationship', 'promise', 'possession', 'location', 'place',
        'time', 'state',
        '人物', '关系', '场景', '事件', '约定', '计划', '细节', '物品', '地点', '状态', '剧情',
    ]);
    // Lines carry the people they concern so a fact stays attributable once it leaves the entry list.
    const label = function (entry) {
        const tags = Array.isArray(entry.tags) ? entry.tags : [];
        const names = tags.filter(function (tag) {
            return tag.length <= 8 && /^[\u4e00-\u9fffA-Za-z]+$/.test(tag) && !CATEGORY_TAGS.has(tag);
        });
        return names.length ? '[' + names.slice(0, 2).join('、') + '] ' : '';
    };
    // Pinned rows come before everything else, including the story. They are the rows the reader
    // asked to be held still, and a reader who pins a fact has said it matters more than the
    // narrative around it. They skip the contradiction filter on purpose: pinning outranks
    // inference, and hiding the row the reader chose would make the pin look broken.
    const pinnedAll = (Array.isArray(memory.entries) ? memory.entries : []).filter(function (entry) {
        return entry && entry.pinned === true;
    });
    const pinnedIds = new Set(pinnedAll.map(function (entry) { return entry.id; }));
    // Arcs come first because they are the oldest: the block then reads in chronological order.
    //
    // They are also the first thing dropped when the block is small. An arc is a summary of a
    // stretch nobody asked about, while the rows are what answers the line in hand; at a small
    // budget the two arcs took most of the narrative share and the digest still needed its floor,
    // which left nothing for rows at all — measured as zero rows in a thousand-character block.
    const arcs = Array.isArray(memory.arcs) ? memory.arcs.slice(-MAX_ARCS_IN_BLOCK) : [];
    for (const arc of arcs) {
        if (arc && arc.text) pushNarrative('更早的经过：' + arc.text);
    }
    // The story as a chain, oldest first. Each pass writes one passage, so the beginning keeps its
    // own words instead of being squeezed again by every later rewrite; the newest passage is the
    // one the reader is walking into and gets a floor of its own, the older ones only take what the
    // narrative share has left.
    const chain = memory.digest || (Array.isArray(memory.summaries) && memory.summaries.length)
        ? story.chain(memory)
        : [];
    for (let index = 0; index < chain.length; index += 1) {
        const newest = index === chain.length - 1;
        const room = newest
            ? Math.max(narrativeCap - narrative, Math.min(120, Math.floor(budget * 0.5)))
            : Math.max(0, narrativeCap - narrative);
        if (room <= 0) break;
        pushNarrative(clipLine((newest ? '此前发生的事：' : '更早的经过：') + chain[index], room));
    }
    // Pinned rows sit above the events, the attributes and the rest of the entries: they are what
    // the reader said must not be lost, so they take their room before anything competes for it.
    for (const entry of pinnedAll) {
        push(clipLine('- 固定：' + label(entry) + entry.text, MAX_ENTRY_CHARS));
    }
    // The people the line named, one folded line each, before the story and the rows: "who is she,
    // what does she hold, who is she to me" is what a name is asked for, and the archive answers
    // all three only if they are gathered around that name instead of spread over the cast.
    for (const line of sheetLines) push(line);
    const eventNodes = netByKind('event');
    // An empty list is not a network that answered "none of these": a network that found only
    // places and people would otherwise silence every event, and the same for the rows below.
    // The check is for length, and the flat selection is the fallback.
    const eventRows = eventNodes && eventNodes.length
        ? eventNodes.map(function (node) { return { row: node.row, lift: liftTag(node) }; })
        : selectEvents(memory.events, query, focus).map(function (row) { return { row: row, lift: '' }; });
    // Two turning points at most, and one when a person's sheet took the room above: the scene
    // block right before this one already carries the last stretches for anybody who was in them,
    // so a second event line here is the same fact told twice in different words.
    const eventLimit = sheetLines.length ? 1 : MAX_EVENTS_IN_BLOCK;
    for (const item of eventRows.slice(0, eventLimit)) {
        const event = item.row;
        const why = [];
        if (event.cause) why.push('起因：' + event.cause);
        if (event.effect) why.push('结果：' + event.effect);
        const line = '- 事件：' + event.text + (why.length ? '（' + why.join('；') + '）' : '') + item.lift;
        if (push(clipLine(line, MAX_EVENT_CHARS)) && sink) {
            sink.events.push(event.id);
            noteHit(sink, 'eventHits', event, 'event');
        }
    }
    // Attributes before the free-text entries: one line per subject and predicate, already
    // superseded, so a value does not depend on which narrative row happened to be selected.
    // A person the line named counts as being on stage here: their attributes are the answer to
    // the question, and the render is capped, so without this they lose their slot to whoever
    // happens to be in the room.
    for (const line of factsModule.render(
        memory.attributes,
        (focus && Array.isArray(focus.people) ? focus.people : [])
            .concat(network && Array.isArray(network.named) ? network.named : []),
        6,
        240,
    )) {
        push(line);
    }
    const entryNodes = netByKind('entry');
    const entryLift = new Map();
    const rawEntries = entryNodes && entryNodes.length
        ? entryNodes.map(function (node) {
            const tag = liftTag(node);
            if (tag && node.row && node.row.id) entryLift.set(node.row.id, tag);
            return node.row;
        })
        : selectEntries(memory.entries, query, focus, options);
    const entries = rawEntries.filter(function (entry) {
        return !pinnedIds.has(entry.id);
    });
    // Lines carry the people they concern so a fact stays attributable once it leaves the entry list.
    // Two filters before the budget is spent, because both cost precision rather than space:
    // an entry that restates a value the attributes already replaced is a contradiction in the
    // prompt, and an entry the current slots already carry adds a third copy of the same fact.
    const attributes = Array.isArray(memory.attributes) ? memory.attributes : [];
    const live = attributes.filter(function (row) { return row && row.to === null; });
    const retired = attributes.filter(function (row) {
        return row && typeof row.to === 'number' && row.value;
    });
    // An attribute value usually carries a qualifier in brackets that the entry that stated it
    // never had, so the bare value is tried as well as the whole of it.
    const namesSubjectAnd = function (entry, row) {
        const text = String(entry.text || '');
        if (text.indexOf(row.subject) < 0) return false;
        const value = String(row.value || '');
        if (!value) return false;
        if (text.indexOf(value) >= 0) return true;
        const bare = value.replace(/[（(][^）)]*[）)]/g, '').trim();
        return bare.length >= 2 && text.indexOf(bare) >= 0;
    };
    const contradicted = function (entry) {
        return retired.some(function (row) { return namesSubjectAnd(entry, row); });
    };
    const carried = function (entry) {
        return live.some(function (row) { return namesSubjectAnd(entry, row); });
    };
    const open = entries.filter(function (entry) {
        return entry.kind === 'open' && !contradicted(entry);
    }).slice(-MAX_OPEN);
    const facts = entries.filter(function (entry) {
        return entry.kind !== 'open' && !contradicted(entry);
    });
    // Anything the slots already state goes last instead of first: it still reaches the prompt
    // when there is room, but it no longer takes the room a fresh detail needed.
    //
    // That reordering is for the flat selection, which has no order of its own. A network does:
    // its rows arrive sorted by how far they are from the question, and a name's ramp is only a
    // ramp if it is read in that order, so the network path keeps the list it was given.
    const fresh = facts.filter(function (entry) { return !carried(entry); });
    const repeated = facts.filter(carried);
    // An entry that does not fit is skipped, not a reason to stop: a later shorter one may fit,
    // and dropping everything after the first big entry would waste the rest of the budget.
    // Associated rows are capped: the block answers the sentence first and the neighbourhood
    // second, and an uncapped ring of associations crowded out the rows that actually matched.
    let liftedEntries = 0;
    // The newest floor anything in the archive covers. A row that sits far behind it is not wrong,
    // it is old: "he lived at the inn" was true once and the block should say so rather than leave
    // the model to guess between two rows that never mention time.
    const newestFloor = (Array.isArray(memory.entries) ? memory.entries : []).reduce(function (top, row) {
        if (!row || row.retired === true) return top;
        const at = typeof row.to === 'number' ? row.to : row.from;
        return typeof at === 'number' && at > top ? at : top;
    }, -1);
    const olderMark = function (entry) {
        if (newestFloor < 0) return '';
        const at = typeof entry.to === 'number' ? entry.to : entry.from;
        if (typeof at !== 'number' || at < 0) return '';
        return newestFloor - at > STALE_FLOORS ? '（较早）' : '';
    };
    // The rows get the whole budget from here on: everything before them has already taken what
    // it was allowed, and what is left belongs to the answer.
    ceiling = budget;
    for (const entry of (entryNodes ? facts : fresh.concat(repeated))) {
        const lift = entryLift.get(entry.id) || '';
        if (lift) {
            if (liftedEntries >= 18) continue;
            liftedEntries += 1;
        }
        if (push('- ' + label(entry) + entry.text + olderMark(entry) + lift) && sink) {
            sink.entries.push(entry.id);
            noteHit(sink, 'hits', entry, entry.kind || 'entry');
        }
    }
    for (const entry of open) {
        const lift = entryLift.get(entry.id) || '';
        if (push('- 还没解决：' + entry.text + lift) && sink) {
            sink.entries.push(entry.id);
            noteHit(sink, 'hits', entry, entry.kind || 'entry');
        }
    }
    if (lines.length === 0) return '';
    return '<memory>\n' + lines.join('\n') + '\n</memory>';
}

function bigrams(text) {
    const value = String(text || '').replace(/\s+/g, '');
    const out = new Set();
    for (let index = 0; index < value.length - 1; index += 1) {
        out.add(value.slice(index, index + 2));
    }
    return out;
}

// Query grams made only of function characters match almost every entry and would turn the
// selection back into "the newest 24". Content grams — a name, an item, a noun like thunder —
// are the signal.
const FUNCTION_CHARS = new Set('的了是在有我不你他她它吗呢吧啊呀哦么也都被把和跟对让'.split(''));

function queryGrams(text) {
    const grams = bigrams(text);
    for (const gram of Array.from(grams)) {
        if (FUNCTION_CHARS.has(gram[0]) && FUNCTION_CHARS.has(gram[1])) grams.delete(gram);
    }
    return grams;
}

/**
 * How well one entry answers this question: the reader's own words at full weight, the rest of
 * their synonym groups at a discount, and a small bonus for every concept the pair share.
 *
 * Without the second and third term a paraphrase scored zero and the entry was never selected, no
 * matter how plainly it stated the answer.
 */
// A row's tokens never change once it is read, and every generation rescored every row. The
// split and the concept lookup are the whole cost of entryScore, so they are kept per row object
// and reused; salience/hits are deliberately not cached because consolidation and the reinforcement
// path do mutate those in place.
const entryTokensCache = new WeakMap();

function prepareEntry(entry) {
    const cached = entryTokensCache.get(entry);
    if (cached) return cached;
    // Cue words ride with the text: they were written at consolidation time to name when this
    // row will matter, which is exactly what the query is asking.
    const cues = Array.isArray(entry.cues) ? entry.cues.join(' ') : '';
    const tokens = bigrams(String(entry.text || '') + ' ' + cues);
    const prepared = {
        tokens: tokens,
        concepts: lexicon.strongConcepts(lexicon.conceptsOf(tokens)),
    };
    entryTokensCache.set(entry, prepared);
    return prepared;
}

function entryScore(entry, weights, concepts) {
    if (!weights || !weights.size) return 0;
    if (!entry || typeof entry !== 'object') return 0;
    const prepared = prepareEntry(entry);
    let score = 0;
    for (const token of prepared.tokens) {
        const weight = weights.get(token);
        if (weight) score += weight;
    }
    if (concepts && concepts.size) {
        for (const id of prepared.concepts) {
            if (concepts.has(id)) score += 1.5;
        }
    }
    return score;
}

/**
 * The events worth a line this turn. Two gates, because an event line competes with an entry for
 * the same budget: a turn that asks about a cause gets the most recent event, and a turn that does
 * not gets an event only when it shares real words with it or names someone on stage.
 */
function selectEvents(events, query, focus) {
    const list = (Array.isArray(events) ? events : []).filter(function (event) {
        return event && typeof event.text === 'string' && event.text;
    });
    if (!list.length) return [];
    const grams = queryGrams(String(query || ''));
    const weights = lexicon.expand(grams);
    const concepts = lexicon.strongConcepts(lexicon.conceptsOf(grams));
    const people = focus && Array.isArray(focus.people) ? focus.people : [];
    const causal = CAUSAL_MARKERS.some(function (marker) {
        return String(query || '').indexOf(marker) >= 0;
    });
    const scored = list.map(function (event, index) {
        const haystack = event.text + ' ' + (event.cause || '') + ' ' + (event.effect || '');
        let score = weights.size ? entryScore({ text: haystack }, weights, concepts) : 0;
        if (Array.isArray(event.who)) {
            for (const name of event.who) {
                if (people.indexOf(name) >= 0) score += 2;
            }
        }
        // An outburst or a reveal outranks a same-scored turn that merely happened.
        score += ((event.salience || 1) - 1) * 1.5;
        return { event: event, score: score, index: index };
    });
    // A turn that asks about a cause can take an event that only names someone on stage; any other
    // turn needs real word overlap, and if nothing overlaps a why-question still gets the newest
    // event with a cause, because the question was asked and an empty answer is worse.
    let chosen = scored.filter(function (row) { return row.score >= (causal ? 2 : 4); });
    if (!chosen.length && causal) {
        const withCause = scored.filter(function (row) { return row.event.cause; });
        if (withCause.length) chosen = [withCause[withCause.length - 1]];
    }
    chosen.sort(function (a, b) { return b.score - a.score || a.index - b.index; });
    return chosen.slice(0, MAX_EVENTS_IN_BLOCK).map(function (row) { return row.event; });
}

function clipLine(text, limit) {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    return value.length > limit ? value.slice(0, limit) + '…' : value;
}

/**
 * The entries to render, in chronological display order.
 *
 * Real sidecars tag each entry with the people it involves, and the present cast is the best
 * guess at what the next turn is about: a fact about someone in the room beats a newer fact
 * about someone who left forty turns ago. Scores are that prior plus word overlap with the turn;
 * unmatched entries fill whatever budget is left, newest first.
 */
function selectEntries(entries, query, focus, options) {
    const list = (Array.isArray(entries) ? entries : [])
        // Retired entries stay in the sidecar as history; their replacement arrived in the same
        // consolidation answer, and injecting both would put a contradiction in the prompt.
        .filter(function (entry) { return entry && entry.retired !== true; });
    const settings = options || {};
    const grams = queryGrams(String(query || ''));
    // Widened once per query: the same map scores every entry, so the cost is one lookup per gram.
    // The chat's own equivalences ride on top of the static groups, so a paraphrase this chat
    // invented reaches the row even though no general synonym covers it.
    const weights = bridges.widen(lexicon.expand(grams), settings.bridges, query).weights;
    const timeBias = typeof settings.timeBias === 'function' ? settings.timeBias : null;
    const concepts = lexicon.strongConcepts(lexicon.conceptsOf(grams));
    const people = (focus && Array.isArray(focus.people) ? focus.people : [])
        .filter(function (name) { return name && name.length > 1; });
    if (!grams.size && !people.length) return list.slice(-MAX_ENTRIES);
    const scored = list.map(function (entry, index) {
        const tags = Array.isArray(entry.tags) ? entry.tags : [];
        let score = 0;
        for (const person of people) {
            if (tags.indexOf(person) >= 0) score += 4;
            else if (String(entry.text || '').indexOf(person) >= 0) score += 1;
        }
        if (weights.size) score += entryScore(entry, weights, concepts);
        // Salience and reuse: a row this slice itself made matter, or one the prompt has drawn
        // on before and found useful, outranks an equally matching quiet detail.
        score += ((entry.salience || 1) - 1) * 1.5 + 0.5 * Math.min(entry.hits || 0, 4);
        // A time word in the question narrows which stretch of the chat it is about. It scales a
        // score that already exists, so it reorders matches and never creates one.
        if (timeBias && score > 0) score *= timeBias(entry.from, entry.to);
        // A tiny recency tiebreak so a chat with no overlap still reads newest-first.
        return { entry: entry, score: score, index: index };
    });
    const matched = scored.filter(function (row) { return row.score > 0; });
    if (!matched.length) return list.slice(-MAX_ENTRIES);
    matched.sort(function (a, b) { return b.score - a.score || b.index - a.index; });
    const ordered = matched.map(function (row) { return row.entry; });
    // Priority is an order, not a filter: whatever did not match still fills the budget the
    // matches left, newest first. A fixed cap here once ended a real block at half its budget.
    const chosen = new Set(ordered);
    for (let index = list.length - 1; index >= 0 && ordered.length < MAX_ENTRIES; index -= 1) {
        if (!chosen.has(list[index])) {
            ordered.push(list[index]);
            chosen.add(list[index]);
        }
    }
    return ordered;
}

/***
 * Scored search across every memory kind of one chat, for the agent's memory_search tool.
 * The injection composes one budgeted block; this answers a question, so it returns ranked
 * matches with their floors instead of a full window. Ranking shares the injection's signals:
 * word overlap (cue words included), tag and people bonuses, salience and reuse count.
 */
function searchMemory(memory, query, options) {
    const limit = Math.min(Math.max((options && options.limit) || 10, 1), 50);
    const kinds = options && Array.isArray(options.kinds) && options.kinds.length
        ? options.kinds
        : ['entry', 'event', 'scene', 'attribute'];
    const people = options && Array.isArray(options.people)
        ? options.people.filter(function (name) { return name && name.length > 1; })
        : [];
    const grams = queryGrams(String(query || ''));
    // The chat's own equivalences widen the query here as well: this path scores entries through
    // posting lists rather than through selectEntries, so a learned pair has to be folded into the
    // weights before the walk or it would only ever help the fallback path.
    const weights = grams.size
        ? bridges.widen(lexicon.expand(grams), memory.bridges, String(query || '')).weights
        : null;
    const concepts = lexicon.strongConcepts(lexicon.conceptsOf(grams));
    const timeBias = options && typeof options.timeBias === 'function' ? options.timeBias : null;
    const out = [];
    if (!memory) return out;

    if (kinds.indexOf('entry') >= 0) {
        for (const entry of (memory.entries || [])) {
            if (!entry || entry.retired === true) continue;
            const tags = Array.isArray(entry.tags) ? entry.tags : [];
            let score = 0;
            for (const person of people) {
                if (tags.indexOf(person) >= 0) score += 4;
                else if (String(entry.text || '').indexOf(person) >= 0) score += 1;
            }
            if (weights) score += entryScore(entry, weights, concepts);
            score += ((entry.salience || 1) - 1) * 1.5 + 0.5 * Math.min(entry.hits || 0, 4);
            if (score > 0) {
                out.push({
                    kind: entry.kind === 'open' ? 'open' : 'entry',
                    text: entry.text,
                    from: typeof entry.from === 'number' ? entry.from : -1,
                    to: typeof entry.to === 'number' ? entry.to : -1,
                    salience: entry.salience || 1,
                    hits: entry.hits || 0,
                    tags: tags,
                    score: score,
                });
            }
        }
    }

    if (kinds.indexOf('event') >= 0) {
        for (const event of (memory.events || [])) {
            if (!event) continue;
            const hay = [event.text, event.when, event.cause, event.effect].join(' ');
            let score = 0;
            for (const person of people) {
                if ((event.who || []).indexOf(person) >= 0) score += 4;
                else if (hay.indexOf(person) >= 0) score += 1;
            }
            if (weights) score += entryScore({ text: hay }, weights, concepts);
            score += ((event.salience || 1) - 1) * 1.5;
            if (score > 0) {
                out.push({
                    kind: 'event',
                    text: event.text,
                    from: typeof event.from === 'number' ? event.from : -1,
                    to: typeof event.to === 'number' ? event.to : -1,
                    who: event.who || [],
                    salience: event.salience || 1,
                    score: score,
                });
            }
        }
    }

    if (kinds.indexOf('scene') >= 0) {
        for (const scene of (memory.scenes || [])) {
            if (!scene) continue;
            const hay = [scene.location, scene.time, scene.summary, scene.event,
                (scene.present || []).join(' ')].join(' ');
            let score = 0;
            for (const person of people) {
                if ((scene.present || []).indexOf(person) >= 0) score += 4;
                else if (hay.indexOf(person) >= 0) score += 1;
            }
            if (weights) score += entryScore({ text: hay }, weights, concepts);
            if (score > 0) {
                out.push({
                    kind: 'scene',
                    text: scene.event || scene.summary || '',
                    from: typeof scene.from === 'number' ? scene.from : -1,
                    to: typeof scene.to === 'number' ? scene.to : -1,
                    location: scene.location || '',
                    present: scene.present || [],
                    score: score,
                });
            }
        }
    }

    if (kinds.indexOf('attribute') >= 0) {
        for (const row of (memory.attributes || [])) {
            if (!row) continue;
            const hay = [row.subject, row.predicate, row.value].join(' ');
            let score = 0;
            if (people.indexOf(row.subject) >= 0) score += 4;
            if (weights) score += entryScore({ text: hay }, weights, concepts);
            if (score > 0) {
                out.push({
                    kind: 'attribute',
                    text: row.subject + '｜' + row.predicate + '：' + row.value,
                    from: -1,
                    to: -1,
                    score: score,
                });
            }
        }
    }

    out.sort(function (a, b) { return b.score - a.score; });
    return out.slice(0, limit);
}


// Category words double as tags in real sidecars; they link nothing.
const NETWORK_CATEGORY = new Set([
    'person', 'people', 'character', 'characters', 'event', 'events', 'plan', 'detail',
    'item', 'items', 'object', 'objects', 'scene', 'scenes',
    'relation', 'relations', 'relationship', 'promise', 'possession', 'location', 'place',
    'time', 'state',
    '人物', '关系', '场景', '事件', '约定', '计划', '细节', '物品', '地点', '状态', '剧情',
]);

function peopleOfTags(tags) {
    return (Array.isArray(tags) ? tags : []).filter(function (tag) {
        return tag && tag.length >= 2 && tag.length <= 8 && !NETWORK_CATEGORY.has(tag)
            && /^[一-鿿A-Za-z]+$/.test(tag);
    });
}

/**
 * The names this chat uses for its people: the canonical ones the tags carry, plus the nicknames
 * the archive states outright. A reader types whichever one they remember, and a
 * name they type should reach the same person's rows either way.
 *
 * Nicknames are read from the text rather than asked for again, because the archive already says
 * them in the same shape every time. A row that names two people is not used: which of them the
 * nickname belongs to would be a guess.
 */
// Words the archive states as a form of address rather than a name. A row saying that one
// character calls another "father" reads like a naming statement and is not one, so these never
// become a way to reach anybody.
const ROLE_WORDS = new Set([
    '爸爸', '妈妈', '爹', '娘', '主人', '女儿', '儿子', '姐姐', '妹妹', '哥哥', '弟弟',
    '老公', '老婆', '老师', '同学', '阿姨', '叔叔', '朋友', '女朋友', '男朋友', '宝贝',
]);

const ALIAS_FROM_TEXT = /(?:綽号|绰号|外号|别名|昵称|别称)\s*[「“‘"']?([一-鿿A-Za-z]{2,6})/;

// Tags the archive uses for kinds rather than people. They pass the shape test (two characters,
// letters only) and would otherwise become names the line could "mention".
const KIND_TAGS = new Set([
    'place', 'places', 'object', 'objects', 'person', 'people', 'event', 'promise', 'scene',
    '地点', '物品', '事件', '人物', '关系', '时间', '状态', '约定', '场景',
]);

function personTable(memory) {
    if (memory.__personTable) return memory.__personTable;
    const names = new Set();
    const alias = new Map();
    (memory.entries || []).forEach(function (entry) {
        if (!entry || entry.retired) return;
        const people = peopleOfTags(entry.tags).filter(function (tag) { return !KIND_TAGS.has(tag); });
        people.forEach(function (name) { names.add(name); });
        if (people.length !== 1 || typeof entry.text !== 'string') return;
        const hit = ALIAS_FROM_TEXT.exec(entry.text);
        if (hit && hit[1] && hit[1] !== people[0] && !ROLE_WORDS.has(hit[1])) {
            if (!alias.has(hit[1])) alias.set(hit[1], people[0]);
        }
    });
    (memory.attributes || []).forEach(function (row) {
        if (!row || row.to !== null) return;
        // The address-form predicate is left out on purpose: the archive uses it for how one
        // person addresses another, so taking the value as their own name pointed a name at the
        // wrong person. Only the predicates that name the subject are used.
        if (['别名', '昵称', '绰号', '外号', '别称'].indexOf(row.predicate) < 0) return;
        const value = String(row.value || '').trim();
        const subject = String(row.subject || '').trim();
        if (!/^[一-鿿A-Za-z]{2,4}$/.test(value)) return;
        // The archive does record forms of address under the alias predicate, which is a fact
        // about how somebody addresses a third person. Those are not names.
        if (ROLE_WORDS.has(value)) return;
        if (!subject || subject === value || alias.has(value)) return;
        names.add(subject);
        alias.set(value, subject);
    });
    // The chat's learned pairs: a title and a name, a nickname and a name. They are what the reader types when
    // the character has walked out of the room, so the name they resolve to is the only way the
    // line can reach her rows. Only pairs where exactly one side is already a name are used: two
    // known names are two people, and collapsing them would put one person's rows under another.
    (memory.bridges || []).forEach(function (pair) {
        if (!pair) return;
        // Stored pairs are {a, b}; a bare two-item list is what a caller building one on the fly
        // has at hand. Reading only one shape silently taught nothing.
        const first = String(pair.a !== undefined ? pair.a : pair[0] || '').trim();
        const second = String(pair.b !== undefined ? pair.b : pair[1] || '').trim();
        if (first.length < 2 || second.length < 2 || first === second) return;
        const firstIsName = names.has(first);
        const secondIsName = names.has(second);
        if (firstIsName && !secondIsName) {
            if (!alias.has(second)) alias.set(second, first);
        } else if (secondIsName && !firstIsName) {
            if (!alias.has(first)) alias.set(first, second);
        }
    });
    // A chat calls people by half their name, dropping the surname: the last two characters are
    // the given name and the one a reader reaches for; only the forms that point at exactly one
    // person are kept.
    const byShort = new Map();
    names.forEach(function (name) {
        if (name.length < 3 || !/^[一-鿿]{3,}$/.test(name)) return;
        const short = name.slice(-2);
        if (byShort.has(short) && byShort.get(short) !== name) {
            byShort.set(short, '');
            return;
        }
        byShort.set(short, name);
    });
    byShort.forEach(function (name, short) {
        if (name && !names.has(short)) alias.set(short, name);
    });
    const table = { names: names, alias: alias };
    // Cached on the memory object, which the reader hands out per file: the table is a pure
    // function of the archive and rebuilding it per turn would cost more than the walk.
    Object.defineProperty(memory, '__personTable', { value: table, enumerable: false });
    return table;
}

/** The people a line names outright, nicknames resolved to the name the tags use. */
function peopleInLine(memory, query) {
    const line = String(query || '');
    if (!line) return [];
    const table = personTable(memory);
    const found = new Set();
    // Longest first, so a full name wins over the given name alone and a nickname cannot shadow
    // either.
    const keys = Array.from(table.names).concat(Array.from(table.alias.keys()))
        .filter(function (key) { return key.length >= 2; })
        .sort(function (a, b) { return b.length - a.length; });
    for (const key of keys) {
        if (line.indexOf(key) < 0) continue;
        found.add(table.alias.get(key) || key);
    }
    return Array.from(found);
}

/**
 * What this chat knows about one person, folded into the four things a later turn asks about:
 * who they are to the protagonist, what state they are in, what they hold, and who they stand
 * next to.
 *
 * Every piece already exists — an attribute per subject, an item holder, a relation row — but it
 * exists scattered, and each of those renders is capped for the whole cast. A person who is not on
 * stage therefore loses their lines to whoever is. Reading the same rows around one name, and
 * putting that read on a single line, is what a name the reader typed is asking for.
 */
const SHEET_RELATION = ['身份', '关系', '角色', '立场', '职责'];
const SHEET_STATE = ['状态', '心情', '目标', '打算', '伤势', '状况', '任务', '所在地'];
const SHEET_HOLD = ['持有', '手持', '归属', '拥有', '携带', '佩带'];

/** Length of the longest run both strings carry, capped at `cap` so the scan stays linear-ish. */
function sharedRun(a, b, cap) {
    const limit = cap || Math.min(a.length, b.length);
    let best = 0;
    for (let i = 0; i < a.length && best < limit; i += 1) {
        for (let size = best + 1; size <= limit && i + size <= a.length; size += 1) {
            if (b.indexOf(a.slice(i, i + size)) < 0) break;
            best = size;
        }
    }
    return best;
}

function personSheet(memory, person, slots) {
    const live = (Array.isArray(memory.attributes) ? memory.attributes : []).filter(function (row) {
        return row && row.to === null && row.subject === person;
    });
    const first = function (predicates) {
        for (const name of predicates) {
            for (const row of live) {
                if (row.predicate === name && row.value) return String(row.value);
            }
        }
        return '';
    };
    const slotPerson = slots && Array.isArray(slots.people)
        ? slots.people.find(function (row) { return row && row.name === person; })
        : null;
    const clauses = [];
    const add = function (label, value, limit) {
        const text = String(value || '').replace(/\s+/g, ' ').trim();
        if (!text) return;
        clauses.push(label + '：' + clipLine(text, limit));
    };
    // The person slot is the model's own answer to "who is this to the reader", rewritten every
    // pass; the attribute is the same claim in the fact table. Either will do — but when the slot
    // has it, the state block above is already printing it for this person, and paying for the
    // same sentence twice is what the block's budget cannot afford. The sheet then carries only
    // what the state block does not say per person: what they hold and who they stand next to.
    if (!(slotPerson && slotPerson.relation)) add('身份', first(SHEET_RELATION), 36);
    if (!(slotPerson && slotPerson.status)) add('现状', first(SHEET_STATE), 30);
    const holds = [];
    for (const row of live) {
        if (SHEET_HOLD.indexOf(row.predicate) < 0 || !row.value) continue;
        // The possession predicate is written both ways round in real archives: the subject is
        // the thing on one pass and the holder on the next, so whichever side is not this person
        // is the object.
        const item = row.subject === person ? row.value : row.subject;
        if (item && item !== person) holds.push(String(item));
    }
    if (slots && Array.isArray(slots.items)) {
        for (const row of slots.items) {
            if (row && row.holder === person && row.name) holds.push(String(row.name));
        }
    }
    const carried = [];
    for (const name of holds) {
        // An item slot sometimes holds a sentence instead of a thing, and clipping one of those
        // leaves a fragment that reads worse than nothing.
        if (name.length < 2 || name.length > 14 || /[，。；！？]/.test(name) || /^无[（(]/.test(name)) continue;
        // The same object arrives under two names in one archive — a later pass writes a longer
        // form of the same noun — and two names for one thing read as two things. A shared run of
        // four characters is the test.
        if (carried.some(function (seen) { return sharedRun(seen, name) >= 4; })) continue;
        carried.push(name);
        if (carried.length >= 2) break;
    }
    if (carried.length) add('持有', carried.join('、'), 28);
    const ties = [];
    const tied = new Set();
    if (slots && Array.isArray(slots.relations)) {
        for (const row of slots.relations) {
            if (!row || !row.a || !row.b || !row.label) continue;
            if (row.a !== person && row.b !== person) continue;
            const other = row.a === person ? row.b : row.a;
            const label = String(row.label).trim();
            // One line per other person: a pair that changed twice reads as two relations, and the
            // sheet is a summary, not a log.
            if (!other || other === person || label.length > 16 || tied.has(other)) continue;
            tied.add(other);
            ties.push('与' + other + '：' + label);
            if (ties.length >= 2) break;
        }
    }
    for (const tie of ties) clauses.push(tie);
    if (!clauses.length) return '';
    return person + '｜' + clauses.join('；');
}


/**
 * The graph a chat's sidecar implies, built once per memory object and reused until the file is
 * re-read. Building it is the expensive part (every row tokenised, every person bucketed) and a
 * question only ever scores a slice of it, so the cost belongs to the file, not to the turn.
 *
 * The structure is derived, never stored: entries/events/scenes/attributes in, plus the postings
 * list a word lookup needs and the person/place/floor buckets the expansion walks.
 */
const networkCache = new WeakMap();

function nodeTokens(node) {
    // Must mirror exactly what entryScore will be given, or a row could hide from the candidate
    // lookup that its own score says it answers.
    const hay = node.kind === 'event'
        ? [node.text, node.row.when, node.row.cause, node.row.effect].join(' ')
        : node.text;
    const cues = Array.isArray(node.row.cues) ? node.row.cues.join(' ') : '';
    return bigrams(hay + ' ' + cues);
}

// A vague line can touch one row, and a web grown from one point is a line. Below this many
// anchors the first ring is allowed to grow wider instead of inventing anchors: filling the
// web's centre with recent rows pulled in unrelated neighbours, which is worse than a narrow web.
const MIN_ANCHORS = 3;
// Weight given to a row that belongs to a person the line names. Deliberately below any word
// match: it decides only that these rows come before the neighbours.
const NAMED_ROW_SCORE = 0.05;
// A name is a deliberate hit on one person, and what the hit is for is everything this chat knows
// about them. Head rows stand with the anchors; the ramp behind them is the rest of that person's
// history, one hop out and fading by rank, so a cast member with a hundred and fifty rows reads as
// a slope — not a wall, and not three sentences.
const NAMED_HEAD = 2;
const NAMED_RAMP = 9;
const NAMED_BASE = 2.6;
const NAMED_STEP = 0.82;

/**
 * Which rows mention an object the current state says is in play. Built once per (archive, slot
 * set) and kept on the index, because the slot list changes far less often than the question.
 */
function itemIndex(index, names) {
    const signature = names.join('\u0000');
    if (index.itemSignature === signature) return index.byItem;
    const map = new Map();
    for (const name of names) {
        const list = [];
        index.nodes.forEach(function (node, position) {
            if (node.text.indexOf(name) >= 0) list.push(position);
        });
        if (list.length > 1) map.set(name, list);
    }
    index.itemSignature = signature;
    index.byItem = map;
    return map;
}

function networkIndexOf(memory) {
    const cached = networkCache.get(memory);
    if (cached) return cached;

    const nodes = [];
    const byId = new Map();
    function addNode(node) {
        if (byId.has(node.id)) return byId.get(node.id);
        node.people = node.people || [];
        node.score = 0;
        node.depth = -1;
        node.via = '';
        nodes.push(node);
        byId.set(node.id, node);
        return node;
    }

    (Array.isArray(memory.entries) ? memory.entries : []).forEach(function (entry) {
        if (!entry || entry.retired === true) return;
        addNode({
            id: 'entry:' + entry.id,
            kind: 'entry',
            row: entry,
            text: String(entry.text || ''),
            from: typeof entry.from === 'number' ? entry.from : -1,
            to: typeof entry.to === 'number' ? entry.to : -1,
            people: peopleOfTags(entry.tags),
        });
    });
    (Array.isArray(memory.events) ? memory.events : []).forEach(function (event, index) {
        if (!event) return;
        addNode({
            id: 'event:' + index,
            kind: 'event',
            row: event,
            text: String(event.text || ''),
            from: typeof event.from === 'number' ? event.from : -1,
            to: typeof event.to === 'number' ? event.to : -1,
            people: (Array.isArray(event.who) ? event.who : []).filter(Boolean),
        });
    });
    (Array.isArray(memory.scenes) ? memory.scenes : []).forEach(function (scene, index) {
        if (!scene) return;
        addNode({
            id: 'scene:' + index,
            kind: 'scene',
            row: scene,
            text: [scene.event, scene.summary].filter(Boolean).join('；'),
            from: typeof scene.from === 'number' ? scene.from : -1,
            to: typeof scene.to === 'number' ? scene.to : -1,
            people: (Array.isArray(scene.present) ? scene.present : []).filter(Boolean),
            place: String(scene.location || ''),
        });
    });
    (Array.isArray(memory.attributes) ? memory.attributes : []).forEach(function (row) {
        if (!row) return;
        addNode({
            id: 'attr:' + row.subject + ':' + row.predicate,
            kind: 'attribute',
            row: row,
            text: String(row.subject || '') + '｜' + String(row.predicate || '') + '：' + String(row.value || ''),
            from: -1,
            to: -1,
            people: row.subject ? [row.subject] : [],
        });
    });

    const postings = new Map();
    nodes.forEach(function (node, index) {
        for (const token of nodeTokens(node)) {
            let list = postings.get(token);
            if (!list) {
                list = [];
                postings.set(token, list);
            }
            if (list[list.length - 1] !== index) list.push(index);
        }
    });

    // The edges the archive states, held both ways round. A pair is written once, by whichever
    // half was consolidated second — the earlier row cannot point at a row that did not exist
    // yet — so a walker that only followed the stored direction would find the pair from one end
    // and not from the other, and which end a question reaches first is not something the
    // archivist controls. Storing it once and reading it both ways also means the file keeps
    // saying exactly what the model said.
    const byLink = new Map();
    (Array.isArray(memory.entries) ? memory.entries : []).forEach(function (entry) {
        if (!entry || entry.retired === true) return;
        const links = entry.relatesTo;
        if (!Array.isArray(links) || !links.length) return;
        const self = byId.get('entry:' + entry.id);
        if (!self) return;
        const position = nodes.indexOf(self);
        if (position < 0) return;
        for (const id of links) {
            if (!id || id === entry.id) continue;
            const other = byId.get('entry:' + id);
            if (!other) continue;
            const at = nodes.indexOf(other);
            if (at < 0) continue;
            if (!byLink.has(entry.id)) byLink.set(entry.id, []);
            if (byLink.get(entry.id).indexOf(at) < 0) byLink.get(entry.id).push(at);
            if (!byLink.has(id)) byLink.set(id, []);
            if (byLink.get(id).indexOf(position) < 0) byLink.get(id).push(position);
        }
    });
    const byPerson = new Map();
    const byPlace = new Map();
    let maxSpan = 0;
    nodes.forEach(function (node, index) {
        for (const person of node.people) {
            if (!byPerson.has(person)) byPerson.set(person, []);
            byPerson.get(person).push(index);
        }
        if (node.place) {
            if (!byPlace.has(node.place)) byPlace.set(node.place, []);
            byPlace.get(node.place).push(index);
        }
        if (node.from >= 0) {
            const span = node.to >= node.from ? node.to - node.from : 0;
            if (span > maxSpan) maxSpan = span;
        }
    });

    // Floors are sorted so "the same stretch" is a window instead of a scan of every other row.
    const byFloor = [];
    nodes.forEach(function (node, index) {
        if (node.from >= 0) byFloor.push({ index: index, from: node.from });
    });
    byFloor.sort(function (a, b) { return a.from - b.from; });
    const floorFrom = byFloor.map(function (row) { return row.from; });

    const built = {
        nodes: nodes,
        // Id lookup for the edges the archive states on its rows. Nodes are keyed "entry:<id>"
        // so a stored link — which carries the entry id alone — resolves in one hop.
        byId: byId,
        // The same edges read backwards as well. A pair is written once, by whichever half was
        // consolidated second — the earlier row cannot point at a row that did not exist yet — so
        // a walker that only followed the stored direction would find the pair from one end and
        // not from the other, and which end the question reaches first is not something the
        // archivist controls.
        byLink: byLink,
        postings: postings,
        byPerson: byPerson,
        byPlace: byPlace,
        byFloor: byFloor,
        floorFrom: floorFrom,
        maxSpan: maxSpan,
        // Per-query scratch state lives on the shared structure: the rows the current question
        // wrote to, and a sequence number that makes "already visited" a single comparison.
        touched: [],
        seq: 0,
    };
    networkCache.set(memory, built);
    return built;
}

/** First position in an ascending array whose value is >= target. */
function lowerBound(values, target) {
    let low = 0;
    let high = values.length;
    while (low < high) {
        const mid = (low + high) >> 1;
        if (values[mid] < target) low = mid + 1;
        else high = mid;
    }
    return low;
}

/**
 * The temporary network a single utterance builds: anchors are the rows the sentence actually
 * touches, and from them the map grows outward along the links the rows already carry (a shared
 * person, the same stretch of floors, the same place). The result is a small relation web built
 * for this one question instead of a flat top-K over the whole archive.
 *
 * Strength decides how far a link is allowed to carry: a shared person or place is strong, floor
 * proximity is weak and stops after one hop. Every expanded row keeps the reason it was pulled
 * in, so the block can say "lifted in by association" instead of pretending it matched.
 */
function buildNetwork(memory, query, options) {
    if (!memory) return { anchors: [], nodes: [], reasons: {}, hot: {} };
    const limit = Math.min(Math.max((options && options.limit) || 44, 4), 80);
    const decay = (options && options.decay) || 0.55;
    const hot = (options && options.hot) || {};
    const focusPeople = (options && options.focus && Array.isArray(options.focus.people))
        ? options.focus.people.filter(function (name) { return name && name.length > 1; })
        : [];
    // The people this line names, whichever name it used — full name, half name, or the nickname
    // the archive states. A name in the line is a direct hit on that person; who merely happens to
    // be present is not, and treating the two the same is what once let two hundred rows about the
    // cast outrank the row the question repeated.
    const namedPeople = peopleInLine(memory, query);
    const grams = queryGrams(String(query || ''));
    // The chat's own equivalences widen the query here as well: this path scores entries through
    // posting lists rather than through selectEntries, so a learned pair has to be folded into the
    // weights before the walk or it would only ever help the fallback path.
    const weights = grams.size
        ? bridges.widen(lexicon.expand(grams), memory.bridges, String(query || '')).weights
        : null;
    const concepts = lexicon.strongConcepts(lexicon.conceptsOf(grams));
    const timeBias = options && typeof options.timeBias === 'function' ? options.timeBias : null;

    const index = networkIndexOf(memory);
    const nodes = index.nodes;
    // Objects the current slots say are in play. A shared key is a stronger link than a shared
    // place: two rows about the same object belong together even when nobody is named in both.
    const slotItems = options && options.slots && Array.isArray(options.slots.items)
        ? options.slots.items
            .map(function (row) { return String((row && row.name) || '').trim(); })
            .filter(function (name) { return name.length >= 2; })
        : [];
    const byItem = slotItems.length ? itemIndex(index, slotItems) : null;
    if (!nodes.length) return { anchors: [], nodes: [], reasons: {}, hot: {} };

    // The structure is shared between queries, so per-query state has to be cleared before the
    // next one — but only for the rows the previous query actually wrote to. A full reset over
    // every row made asking a question cost the size of the archive regardless of how little the
    // question touched, which is exactly what this rewrite was supposed to remove.
    const previous = index.touched;
    for (let i = 0; i < previous.length; i += 1) {
        const node = previous[i];
        node.matchScore = 0;
        node.anchorScore = 0;
        node.score = 0;
        node.depth = -1;
        node.via = '';
    }
    previous.length = 0;
    const seq = (index.seq || 0) + 1;
    index.seq = seq;
    const touch = function (node) {
        if (node.seq === seq) return;
        node.seq = seq;
        previous.push(node);
    };

    // Scoring is a walk of the posting lists instead of a row-by-row pass: a token's weight is
    // added to the rows that carry it, which is the same sum entryScore produced, only computed
    // from the index that already exists. Nothing outside the index can score above zero.
    const scored = new Map();
    const bump = function (position, amount) {
        scored.set(position, (scored.get(position) || 0) + amount);
    };
    if (weights) {
        for (const [token, weight] of weights) {
            const postings = index.postings.get(token);
            if (!postings) continue;
            for (let i = 0; i < postings.length; i += 1) bump(postings[i], weight);
        }
    }
    // One bonus per shared concept, not per shared term: a row that spells the idea twice was
    // never worth double, so each group contributes at most once per row.
    for (const id of concepts) {
        const touched = new Set();
        for (const term of lexicon.termsOf(id)) {
            const postings = index.postings.get(term);
            if (!postings) continue;
            for (let i = 0; i < postings.length; i += 1) {
                if (touched.has(postings[i])) continue;
                touched.add(postings[i]);
                bump(postings[i], 1.5);
            }
        }
    }

    // The rows the cast is named in, whether as a tag or inside the sentence, are anchors even
    // when no word of the question appears in them.
    const candidates = new Set(scored.keys());
    for (const person of focusPeople.concat(namedPeople)) {
        const tagged = index.byPerson.get(person);
        if (tagged) {
            for (let i = 0; i < tagged.length; i += 1) candidates.add(tagged[i]);
        }
        for (const gram of bigrams(person)) {
            const postings = index.postings.get(gram);
            if (postings) {
                for (let i = 0; i < postings.length; i += 1) candidates.add(postings[i]);
            }
        }
    }

    for (const position of candidates) {
        const node = nodes[position];
        // Three things are kept apart here: what the question says (a word match), who it is
        // about, and who is merely present. Only the first may make a row an anchor — summed
        // together, a cast named on two hundred rows anchored two hundred rows for every question
        // and the row that repeated the question never got a slot. Presence still decides the
        // order among equals and fills the slots when the line says nothing at all.
        let matched = scored.get(position) || 0;
        let aboutCast = 0;
        for (const person of focusPeople) {
            if (node.people.indexOf(person) >= 0) aboutCast += 3;
            else if (node.text.indexOf(person) >= 0) aboutCast += 1;
        }
        // A name in the line is not a word match and must not be scored as one: a hundred rows
        // carry the name, and adding them into the same sum is how the row that repeats the
        // question loses its slot. The name is handled after the word anchors are chosen.
        let personScore = 0;
        for (const person of namedPeople) {
            if (node.people.indexOf(person) >= 0) personScore += 3;
            else if (node.text.indexOf(person) >= 0) personScore += 1;
        }
        let boost = 0;
        if (node.kind === 'entry' || node.kind === 'event') {
            boost += ((node.row.salience || 1) - 1) * 0.8;
        }
        if (node.kind === 'entry') boost += 0.4 * Math.min(node.row.hits || 0, 4);
        const heat = hot[node.id];
        if (typeof heat === 'number' && heat > 0) boost += heat * 2;
        // A time word in the question scales how much a row counts, so a question about yesterday
        // anchors on yesterday's rows rather than on the ones that merely repeat its words.
        if (timeBias && matched > 0) {
            const row = node.row || {};
            matched *= timeBias(row.from, row.to);
        }
        touch(node);
        node.matchScore = matched;
        node.castScore = aboutCast;
        node.personScore = personScore;
        // Who is present ordering the anchors was the third way the same crowd got in: on a tie
        // at one matched word, the rows about the cast won and the row that actually answered
        // stayed out. Presence now only breaks the tie inside the fill below.
        node.anchorScore = matched + boost;
    }

    // Anchors come from the rows just scored; ties break by archive position, so the same
    // question keeps the same first anchor from one turn to the next.
    const anchorRows = [];
    for (const position of candidates) {
        if (nodes[position].matchScore > 0) anchorRows.push(position);
    }
    // Ordered by what the question says, with the cast only breaking ties. Summed into one number,
    // a row that merely mentions a present name outranked a row that repeats the question, because
    // every row naming two cast members collected two bonuses.
    anchorRows.sort(function (a, b) {
        return nodes[b].matchScore - nodes[a].matchScore
            || nodes[b].anchorScore - nodes[a].anchorScore
            || a - b;
    });
    // The words keep all eight slots even when a person is named: reserving room for their rows
    // knocked out the very anchor that answered the question (a short name matches the whole
    // archive, so the target ranks late among word anchors). The reserve happens the other way
    // round instead — their rows are few and sort ahead of every neighbour.
    const anchors = anchorRows.slice(0, 8).map(function (position) { return nodes[position]; });
    // A line that asks only what just happened still needs a web, so the cast fills the slots the
    // words could not. It only does so after the words have been served, never instead of them.
    if (anchors.length < MIN_ANCHORS) {
        const taken = new Set(anchorRows.slice(0, 8));
        Array.from(candidates)
            .filter(function (position) {
                return !taken.has(position) && nodes[position].castScore > 0;
            })
            .sort(function (a, b) {
                return nodes[b].anchorScore - nodes[a].anchorScore || a - b;
            })
            .slice(0, MIN_ANCHORS - anchors.length)
            .forEach(function (position) {
                anchors.push(nodes[position]);
            });
    }
    anchors.forEach(function (node) {
        node.score = node.score > 0 ? node.score : node.anchorScore;
        node.depth = 0;
        node.via = '';
    });
    if (!anchors.length && !namedPeople.length) return { anchors: [], nodes: [], reasons: {}, hot: {} };

    const picked = new Map();
    anchors.forEach(function (node) { picked.set(node.id, node); });

    // The second hop only walks rows the first hop actually reached, so they are collected here
    // instead of being found by scanning every row again.
    const firstRing = [];
    function offer(candidate, parentScore, depth, via, factor) {
        if (!candidate || candidate.id === undefined) return;
        const next = parentScore * decay * factor;
        if (next <= 0.05) return;
        if (candidate.depth >= 0 && candidate.depth <= depth) {
            if (candidate.score >= next) return;
        }
        touch(candidate);
        candidate.score = next;
        candidate.depth = depth;
        candidate.via = via;
        if (depth === 1 && candidate.ring !== seq) {
            candidate.ring = seq;
            firstRing.push(candidate);
        }
        picked.set(candidate.id, candidate);
    }
    // A name the line says is a direct hit on that person, and what the hit is for is everything
    // this chat has on them: what they did, what they hold, who they are to the protagonist.
    //
    // The head joins at depth 0 — the block reads depth before score, so those rows come before
    // every neighbour and after the rows that share the question's words, whatever the archive
    // size. The rest of that person's history follows as a ramp on the first ring: still ahead of
    // the other neighbours, fading by rank, and because they are ring rows their own people and
    // places carry one hop further. That is the shape the reader asked for — a name lands, then
    // the web spreads outward and thins out, instead of three sentences and a hard stop.
    const sheetPeople = [];
    if (namedPeople.length) {
        const own = [];
        const taken = new Set();
        for (const person of namedPeople) {
            const rows = index.byPerson.get(person) || [];
            for (let i = 0; i < rows.length; i += 1) {
                const node = nodes[rows[i]];
                if (!node || picked.has(node.id) || taken.has(node.id)) continue;
                taken.add(node.id);
                own.push({ node: node, person: person });
            }
        }
        const weight = function (node) {
            const row = node.row || {};
            // A structured row (an attribute) is one clause about the person and is worth more per
            // character than a sentence of narrative, so it leads its own ramp.
            const structured = node.kind === 'attribute' ? 1.5 : 0;
            return structured + ((row.salience || 1) - 1) * 2 + Math.min(row.hits || 0, 3) + (node.to || 0) / 400;
        };
        own.sort(function (a, b) {
            return weight(b.node) - weight(a.node) || (a.node.id < b.node.id ? -1 : 1);
        });
        own.slice(0, NAMED_HEAD + NAMED_RAMP).forEach(function (row, rank) {
            touch(row.node);
            const via = '同一人物「' + row.person + '」';
            if (rank < NAMED_HEAD) {
                // Low score, not a competitive one: depth already puts these first, and a score
                // high enough to compete would push the word anchors out of the budget — the same
                // crowd arriving by a third route.
                row.node.score = NAMED_ROW_SCORE;
                row.node.depth = 0;
                row.node.via = via;
                picked.set(row.node.id, row.node);
                return;
            }
            // The ramp enters through offer so it joins the first ring: its neighbours then come
            // in at the second hop, which is the diffusion the flat top-three never had.
            offer(row.node, NAMED_BASE * Math.pow(NAMED_STEP, rank - NAMED_HEAD), 1, via, 1);
        });
        // The per-person sheet, rendered above the rows: one line that says who this is, what they
        // hold and who they stand next to. The archive has all of it, but scattered across the
        // attribute table and the slots, and the block that renders those is capped for the whole
        // cast — a person who is not on stage loses their lines to whoever is.
        for (const person of namedPeople) {
            const sheet = personSheet(memory, person, options && options.slots);
            if (sheet) sheetPeople.push(sheet);
            if (sheetPeople.length >= 2) break;
        }
    }
    // Person and place links carry; floor proximity is weak and stays one hop. The first hop is
    // capped so the second hop still has room: without a cap the first ring takes the whole
    // budget and nothing two steps out can compete.
    let firstHop = 0;
    const firstHopCap = anchors.length < MIN_ANCHORS ? 20 : 14;
    // The per-channel cap, not the total, is what a one-anchor web actually runs into: with a
    // single centre there are only a few people and places to walk, so each channel gets more.
    const perGroup = anchors.length < MIN_ANCHORS ? 8 : 6;
    // The links the archive states, walked first: two halves of one matter — a debt and its
    // settlement, a promise and the day it was kept — share no words, so no word, name, place or
    // floor channel can ever join them. The edge is the only thing that can. It is deliberately
    // the first channel and the first to be capped: a row that has an explicit partner is more
    // certainly wanted than one that merely shares a name with the anchor.
    let linkHops = 0;
    const linkHopCap = 6;
    for (const node of anchors) {
        if (linkHops >= linkHopCap) break;
        if (node.kind !== 'entry') continue;
        const partners = index.byLink.get(node.row && node.row.id) || [];
        for (const position of partners) {
            if (linkHops >= linkHopCap) break;
            const candidate = nodes[position];
            if (!candidate || candidate === node || candidate.depth >= 0) continue;
            offer(candidate, node.score, 1, '同一件事', 0.45);
            linkHops += 1;
        }
    }
    for (const node of anchors) {
        if (firstHop >= firstHopCap) break;
        for (const person of node.people) {
            const group = index.byPerson.get(person) || [];
            for (let i = 0; i < group.length && i < perGroup; i += 1) {
                const candidate = nodes[group[i]];
                if (candidate.depth >= 0) continue;
                if (firstHop >= firstHopCap) break;
                offer(candidate, node.score, 1, '同一人物「' + person + '」', 1);
                firstHop += 1;
            }
        }
        if (node.place) {
            const group = index.byPlace.get(node.place) || [];
            for (let i = 0; i < group.length && i < perGroup; i += 1) {
                const candidate = nodes[group[i]];
                if (candidate.depth >= 0) continue;
                if (firstHop >= firstHopCap) break;
                offer(candidate, node.score, 1, '同一地点「' + node.place + '」', 0.9);
                firstHop += 1;
            }
        }
        if (byItem) {
            let carried = 0;
            for (const name of slotItems) {
                if (carried >= 4 || firstHop >= firstHopCap) break;
                if (node.text.indexOf(name) < 0) continue;
                const group = byItem.get(name) || [];
                for (let i = 0; i < group.length && i < 4 && carried < 4; i += 1) {
                    const candidate = nodes[group[i]];
                    if (candidate.depth >= 0) continue;
                    if (firstHop >= firstHopCap) break;
                    offer(candidate, node.score, 1, '同一件东西「' + name + '」', 0.85);
                    firstHop += 1;
                    carried += 1;
                }
            }
        }
        // A turning point covers a stretch of floors, so the rows inside it are the same scene
        // even when no name is shared. Weaker than a person, stronger than a neighbour.
        if (node.kind === 'event' && node.from >= 0) {
            let inside = 0;
            for (let i = lowerBound(index.floorFrom, node.from - index.maxSpan);
                i < index.byFloor.length && inside < 4 && firstHop < firstHopCap; i += 1) {
                const row = index.byFloor[i];
                if (row.from > node.to) break;
                const candidate = nodes[row.index];
                if (candidate === node || candidate.depth >= 0) continue;
                if (candidate.to < node.from) continue;
                offer(candidate, node.score, 1, '同一场事件', 0.6);
                firstHop += 1;
                inside += 1;
            }
        }
    }
    // Floor proximity is the weakest link in the map, so it gets a small budget of its own:
    // without one it filled the whole first ring and nothing two steps out could ever enter.
    //
    // The rows are sorted by floor, so an anchor's neighbours are a contiguous window instead of
    // a scan of every row per anchor, which is the one genuinely quadratic step in a request.
    // maxSpan widens the lower edge so a long summary that merely crosses the anchor still
    // counts.
    let floorHops = 0;
    const floorHopCap = 6;
    for (const node of anchors) {
        if (floorHops >= floorHopCap) continue;
        if (node.from < 0) continue;
        const low = node.from - 2 - index.maxSpan;
        const high = node.to + 2;
        let first = -1;
        let second = -1;
        for (let i = lowerBound(index.floorFrom, low); i < index.byFloor.length; i += 1) {
            const row = index.byFloor[i];
            if (row.from > high) break;
            const candidate = nodes[row.index];
            if (candidate === node || candidate.depth >= 0) continue;
            if (candidate.from < 0) continue;
            const gap = Math.max(0, candidate.from - node.to, node.from - candidate.to);
            if (gap > 2) continue;
            // The old order was the sidecar's own row order, which is the node index; keep it so
            // the same two neighbours win.
            if (first < 0 || row.index < first) {
                second = first;
                first = row.index;
            } else if (second < 0 || row.index < second) {
                second = row.index;
            }
        }
        if (first >= 0) {
            offer(nodes[first], node.score, 1, '同一段楼层', 0.7);
            floorHops += 1;
        }
        if (second >= 0 && floorHops < floorHopCap) {
            offer(nodes[second], node.score, 1, '同一段楼层', 0.7);
            floorHops += 1;
        }
    }
    // Second hop: only through people and places reached on the first hop, never through the
    // weak floor link, which would otherwise let the ring creep one floor at a time.
    for (let ring = 0; ring < firstRing.length; ring += 1) {
        const node = firstRing[ring];
        if (node.depth !== 1) continue;
        if (node.via === '同一段楼层') continue;
        for (const person of node.people) {
            const group = index.byPerson.get(person) || [];
            for (let i = 0; i < group.length && i < 4; i += 1) {
                offer(nodes[group[i]], node.score, 2, '同一人物「' + person + '」', 1);
            }
        }
        if (node.place) {
            const group = index.byPlace.get(node.place) || [];
            for (let i = 0; i < group.length && i < 4; i += 1) {
                offer(nodes[group[i]], node.score, 2, '同一地点「' + node.place + '」', 0.9);
            }
        }
    }

    // Anchors first, then the rings. Ordering everything by one score let a row that merely names
    // the cast outrank the row the question actually repeats, so the answer sat past the character
    // budget while its neighbours were printed.
    const chosen = Array.from(picked.values())
        .filter(function (node) { return node.depth >= 0; })
        .sort(function (a, b) { return a.depth - b.depth || b.score - a.score; })
        .slice(0, limit);
    const reasons = {};
    chosen.forEach(function (node) {
        // Anything lifted in says how, whatever its depth: a row pulled in by the name the reader
        // typed is a lift even though it sits with the anchors.
        if (node.via) reasons[node.id] = { depth: node.depth, via: node.via };
    });
    return {
        anchors: anchors.map(function (node) { return node.id; }),
        nodes: chosen,
        reasons: reasons,
        hot: hot,
        // The people the line named, and one folded line about each. composeBlock renders the
        // sheets; the names are also what the attribute list is ordered by.
        named: namedPeople,
        people: sheetPeople,
    };
}


/** Everything the injection needs, or an empty string when this chat has no memory yet. */
function blockForChat(dataRoot, chatIdOrFile, budgetChars, query, focus) {
    const memory = readMemory(dataRoot, chatIdOrFile);
    if (!memory) return '';
    return composeBlock(memory, budgetChars, query, focus);
}

/**
 * The one decision the injection point makes: is this feature on, and does this chat have a block.
 * Kept here rather than inline in the router so it can be tested without express.
 */
function selectBlock(options) {
    if (!options || options.enabled !== true) return '';
    if (!options.dataRoot) return '';
    return blockForChat(options.dataRoot, options.chat, options.budget);
}

/** Turns the page's chat reference into the file name the sidecars are keyed by. */
/**
 * The character a chat belongs to, from the avatar the tavern sends.
 *
 * Two chats can carry the same file name under different characters — the tavern names files by
 * date, not by reader — so the name alone does not identify a chat. The avatar does, and the
 * character directory on disk is named after it without the extension.
 */
function characterIdOf(avatarUrl) {
    const raw = typeof avatarUrl === 'string' ? avatarUrl.trim() : '';
    if (!raw) return '';
    const base = raw.split('/').pop() || raw;
    return base.replace(/\.(png|jpe?g|webp|gif)$/i, '');
}

function chatFileName(chatRef) {
    if (typeof chatRef === 'string' && chatRef.length > 0) return chatRef;
    if (!chatRef || typeof chatRef !== 'object') return '';
    if (typeof chatRef.fileName === 'string' && chatRef.fileName) return chatRef.fileName;
    if (typeof chatRef.chatId === 'string' && chatRef.chatId) return chatRef.chatId;
    return '';
}

/**
 * A share of the prompt window, floored and capped: memory must never crowd out the reply.
 *
 * Six percent with a 4000-character ceiling: a small window still gets 600 characters, enough
 * for the state block and a few rows, while a 32k window can spend the ceiling on detail. The
 * floor matters as much as the share, because a state block alone is worth a few hundred.
 */
function budgetFromPromptTokens(promptTokens) {
    const tokens = Number(promptTokens);
    if (!Number.isFinite(tokens) || tokens <= 0) return undefined;
    return Math.min(Math.max(Math.floor(tokens * 4 * 0.06), 600), 4000);
}

/**
 * Appends the block to the newest user message. The historical part of the prompt stays
 * byte-identical, so the provider's prefix cache survives.
 */
function injectIntoMessages(messages, block) {
    if (!Array.isArray(messages) || !block) return false;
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
        const combined = block + '\n\n' + text;
        if (typeof message.content === 'string') {
            message.content = combined;
        } else if (Array.isArray(message.content)) {
            message.content = [{ type: 'text', text: combined }].concat(
                message.content.filter(function (part) { return part && part.type !== 'text'; }),
            );
        } else {
            message.content = combined;
        }
        return true;
    }
    return false;
}

module.exports = {
    chatFileName: chatFileName,
    characterIdOf: characterIdOf,
    personTable: personTable,
    peopleInLine: peopleInLine,
    budgetFromPromptTokens: budgetFromPromptTokens,
    injectIntoMessages: injectIntoMessages,
    selectBlock: selectBlock,
    DEFAULT_BUDGET_CHARS: DEFAULT_BUDGET_CHARS,
    MAX_ENTRIES: MAX_ENTRIES,
    memoryDir: memoryDir,
    readMemory: readMemory,
    findChatRow: findChatRow,
    composeBlock: composeBlock,
    selectEntries: selectEntries,
    selectEvents: selectEvents,
    searchMemory: searchMemory,
    buildNetwork: buildNetwork,
    blockForChat: blockForChat,
};
