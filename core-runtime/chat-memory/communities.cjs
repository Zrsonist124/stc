'use strict';
// Who belongs together in one chat, written down instead of recomputed.
//
// Two readers need the same answer to "are these two in the same circle": the map, drawn in the
// app, and the retriever, which runs in the core. Computing it twice would let them disagree —
// the map showing a pair together while a search treats them as strangers — and that kind of
// disagreement is the hardest to notice, because both sides are internally consistent.
//
// The evidence is who stood in the same place at the same time: the cast of a scene, and the
// people an event names. Tags are not used: they carry props and places alongside people, and a
// shared chair is not a relationship.

const VERSION = 1;
// A circle needs a member to compare against. One person is not a grouping decision.
const MIN_PEOPLE = 2;
// The weakest row that still counts as "they were together": two people alone in a scene (1.0),
// or three in one place (0.5). Four or more is a crowd — everybody in the street at once — and a
// pair seen only in crowds is not evidence of a circle, which is what keeps a main cast from
// swallowing every passer-by who shared one room with them.
const MIN_LINK = 0.5;

// A scene's cast is not a list of people. It holds crowds ("the boys"), titles ("clan elder"),
// beasts ("a boar") and descriptions ("the two young men in the corner"), because the pass copies
// whatever the prose named. The circles are the only place that has to decide who is a person, so
// the rules sit here.
//
// Structural forms first: a quantity word, a plural, a crowd suffix or a possessive description
// is never a name. Titles and kinship words next. Five characters or more is a sentence fragment
// rather than a name. A trailing animal or insect character names a thing.
const CROWD = /(们|众人|^众|众$|[一二三四五六七八九十百千万几数两](人|名|位|个|口|条|只)|(群|队|帮|伙|等|诸|各)$|的[^的]{0,4}$)/;
const TITLE = /(家老|族老|族长|长老|掌门|管家|管事|下人|侍女|仆人|奴婢|车夫|掌柜|小二|伙计|猎手|猎户|农夫|农人|更夫|武者|食客|组员|下属|手下|路人|士兵|侍卫|护卫|学员|老者|少年|少女|青年|中年|汉子|妇人|女童|孩童|男子|女子|教头|房东|头目|教习|舅父|舅母|师父|师傅|父亲|母亲|爷爷|奶奶|哥哥|姐姐|弟弟|妹妹|老人|年轻人|同窗|老爷子|孙子|队长|局长|部长|老板|经理|司机|医生|老师|学生|保安|寨民|村民|弟子|叛军|敌军|大军|军队|员$|总$|机$|人$|士$|长$)/;
const BEAST = /蛊|兽|禽|虫|猪|猴|狼|虎|蛇|蟒|蛟|鹰|鼠|狗|猫|蝉|蛛|蝎|蚁|蝶|蜂|龟/;
// Predicates the pass only writes about a person. One of these against a name is the proof the
// word lists cannot produce, so it outranks them.
const PERSON_SLOT = /^(身份|关系|职业|职位|立场|职责|年龄|心情|目标|伤势)$/;

function looksLikePerson(name, evidence) {
    if (name.length < 2) return false;
    if (CROWD.test(name) || TITLE.test(name)) return false;
    if (name.length >= 5) return false;
    if (BEAST.test(name.charAt(name.length - 1))) return false;
    if (evidence.has(name)) return true;
    if (BEAST.test(name)) return false;
    return true;
}

/** The names a person attribute vouches for. */
function evidenceOf(memory) {
    const evidence = new Set();
    const rows = Array.isArray(memory && memory.attributes) ? memory.attributes : [];
    for (const row of rows) {
        const subject = String((row && row.subject) || '').trim();
        const predicate = String((row && row.predicate) || '').trim();
        if (subject && PERSON_SLOT.test(predicate)) evidence.add(subject);
    }
    return evidence;
}

/** Every name that appears in a scene's cast or an event's participants. */
function peopleOf(memory, evidence) {
    const known = evidence || evidenceOf(memory);
    const names = new Set();
    const add = function (list) {
        for (const raw of Array.isArray(list) ? list : []) {
            const name = String(raw || '').trim();
            if (name && looksLikePerson(name, known)) names.add(name);
        }
    };
    for (const scene of Array.isArray(memory && memory.scenes) ? memory.scenes : []) {
        add(scene && scene.present);
    }
    for (const event of Array.isArray(memory && memory.events) ? memory.events : []) {
        add(event && event.who);
    }
    return Array.from(names).sort();
}

/**
 * How strongly each pair stood together.
 *
 * A row's weight is shared among the pairs it creates: two people alone in a scene is worth a
 * whole point each way, while eight people in one room is worth an eighth. Without the split, a
 * crowded scene links everybody to everybody, the people graph approaches a complete graph, and
 * every chat ends up with one circle — which draws exactly like no grouping at all.
 */
function pairCounts(memory, keep) {
    const pairs = new Map();
    const tally = function (list) {
        const seen = [];
        for (const raw of Array.isArray(list) ? list : []) {
            const name = String(raw || '').trim();
            // Dropped names are not counted in the split, so the weight follows the people who
            // remain: two of them in a room full of onlookers share the whole point.
            if (!name || (keep && !keep.has(name))) continue;
            if (seen.indexOf(name) < 0) seen.push(name);
        }
        const weight = seen.length > 1 ? 1 / (seen.length - 1) : 0;
        if (!weight) return;
        for (let i = 0; i < seen.length; i += 1) {
            for (let j = i + 1; j < seen.length; j += 1) {
                const key = seen[i] < seen[j]
                    ? seen[i] + '\u0000' + seen[j]
                    : seen[j] + '\u0000' + seen[i];
                pairs.set(key, (pairs.get(key) || 0) + weight);
            }
        }
    };
    for (const scene of Array.isArray(memory && memory.scenes) ? memory.scenes : []) {
        tally(scene && scene.present);
    }
    for (const event of Array.isArray(memory && memory.events) ? memory.events : []) {
        tally(event && event.who);
    }
    return pairs;
}

/**
 * The circles, or null when there is nothing to group.
 *
 * Deterministic by construction: the pairs are walked in insertion order, the union-find keeps
 * the smaller name as the root, and members are written in sorted order. The same rows always
 * produce the same groups — a map that regrouped itself on every pass would read as the memory
 * changing its mind.
 */
function build(memory, now) {
    const people = peopleOf(memory);
    // Fewer than two people is an answer, not a missing computation: the page has to be able to
    // tell "nobody has shared a room yet" from "never computed", or the rebuild button can only
    // produce the same nothing while the map keeps saying it has not been done.
    if (people.length < MIN_PEOPLE) {
        return {
            version: VERSION,
            computedAt: typeof now === 'number' ? now : Date.now(),
            people: people.length,
            groups: [],
        };
    }
    // Circles are the connected parts of the strong links, not a partition of everybody. A person
    // seen once in a crowded room belongs to no circle, and the map should show that rather than
    // seat them with the cast. A union-find is also exactly reproducible: same rows, same groups.
    const parent = new Map();
    people.forEach(function (name) { parent.set(name, name); });
    const find = function (name) {
        let root = name;
        while (parent.get(root) !== root) root = parent.get(root);
        let step = name;
        while (parent.get(step) !== root) {
            const next = parent.get(step);
            parent.set(step, root);
            step = next;
        }
        return root;
    };
    const keep = new Set(people);
    pairCounts(memory, keep).forEach(function (weight, key) {
        if (weight < MIN_LINK) return;
        const at = key.indexOf('\u0000');
        const left = key.slice(0, at);
        const right = key.slice(at + 1);
        const a = find(left);
        const b = find(right);
        if (a !== b) parent.set(a, b);
    });

    const order = new Map();
    const groups = [];
    people.forEach(function (name) {
        const root = find(name);
        if (!order.has(root)) {
            order.set(root, groups.length);
            groups.push({ members: [] });
        }
        groups[order.get(root)].members.push(name);
    });
    // A one-person group says only "no evidence of anybody else"; it is not a circle, and keeping
    // it would make the map look grouped where it is not.
    const kept = groups.filter(function (group) { return group.members.length >= MIN_PEOPLE; });
    // An answer of "no circles" is still an answer. Returning null here made a chat whose records
    // never put two people in one room look exactly like one nobody had ever computed, so the page
    // kept offering a rebuild that could only produce the same nothing.
    return {
        version: VERSION,
        computedAt: typeof now === 'number' ? now : Date.now(),
        // How many people the records named at all: the difference between "nobody has been on
        // stage together yet" and "these two were never alone" is the reader's next question.
        people: people.length,
        groups: kept.map(function (group, index) {
            return { id: 'c' + index, members: group.members };
        }),
    };
}

/**
 * The memory with its circles filled in. A memory with nothing to group loses the field rather
 * than keeping a stale one: the people it named may be gone.
 */
function attach(memory, now) {
    const next = Object.assign({}, memory);
    try {
        const result = build(memory, now);
        if (result) next.communities = result;
        else delete next.communities;
    } catch (error) {
        // A grouping failure must never cost the pass its result.
    }
    return next;
}

module.exports = {
    build: build,
    attach: attach,
};
