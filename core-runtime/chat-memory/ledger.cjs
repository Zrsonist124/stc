'use strict';
// The state ledger: what is true *now* in a chat, as opposed to what happened.
//
// A summary answers "how did we get here"; retrieval answers "which turn said this". Neither
// answers "who is in the room, who is holding the key, what did she promise". That is a state
// question, and it can only be answered from a slot that a new value overwrites.
//
// The extraction is rule-based on purpose: it costs nothing, it is deterministic, and it can run
// on every chat including the ones with no memory yet. Precision beats recall here — a wrong slot
// is worse than a missing one, so every rule needs an explicit verb marker and every entry keeps
// the message it came from.

const MAX_ITEMS = 20;
const MAX_WARDROBE = 8;
const MAX_PROMISES = 10;
const MAX_RELATIONS = 10;
const MAX_PRESENT = 8;
const PRESENT_WINDOW = 12;

// Item names are only accepted when they end with a thing-like suffix or were quoted by the
// author. Without this a long clause hands back a whole phrase as an item, which is worse than no
// slot at all: the model would read it as something the character carries.
const ITEM_SUFFIX = /(钥匙|钥匙扣|刀|剑|枪|书|信|册子|册|卷轴|纸|笔|钱袋|钱|金币|银币|袋|背包|包裹|盒|匣|瓶|壶|杯|碗|药|绳子|绳|链条|链子|灯|灯笼|帽子|外套|披风|衣服|裙子|靴子|鞋|戒指|镯子|项链|表|手机|卡|牌|地图|镜子|梳子|簪子|扇子|伞|拐杖|弓|箭|盾|护甲|玉佩|珠子|石头|花|果子|饼|肉|酒|茶|水壶|火折子|火把|烟|骨头|皮|布|线|针|钉子|铁|铜|银|金|木箱|箱子|箱|柜子|篮子|坛子|罐子|锅|勺子|筷子|桌子|椅子|床|被子|枕头|席子|帘子)$/;

function itemCandidate(raw) {
    // A numeral and its measure word are not part of the object: strip them before the suffix
    // check, or the same thing lands in two slots depending on how it was counted.
    const text = cleanObject(raw).replace(/^[0-9一二三四五六七八九十两几]+[支把个只条件块张枚份本根串]/, '');
    if (!text || text.length > 8) return '';
    if (!/^[一-鿿A-Za-z0-9]+$/.test(text)) return '';
    if (!ITEM_SUFFIX.test(text)) return '';
    if (text.length < 2) return '';
    return text;
}

const GIVE = /(?:把|将)(「[^」]{1,12}」|“[^”]{1,12}”|[^，。；！？\s]{1,12}?)(递给|交给|塞给|送给|还给)([^，。；！？\s]{0,10})/g;
const TAKE_OUT = /(掏出|拿出|取出|摸出|抽出|拔出了?)(「[^」]{1,12}」|“[^”]{1,12}”|[^，。；！？\s]{1,12})/g;
const PUT_IN = /(收进|放进|塞进|装进)(「[^」]{1,12}」|“[^”]{1,12}”|[^，。；！？\s]{1,12})/g;
const LOSE = /(丢掉|扔掉|扔了|弄丢了?)([^，。；！？\s]{0,10})/g;
const DISCARD = /(?:把|将)([^，。；！？\s]{1,12}?)(丢掉|扔掉|扔了|弄丢了?)/g;
// An outfit has to look like clothing: "she put on a layer of cold intent" is a figure of
// speech, and a ledger slot holding it reads as a garment.
const WEAR_SUFFIX = /(外套|披风|斗篷|长袍|袍子|袍|裙子|裙|衬衫|上衣|衣服|衣|裤子|裤|鞋子|鞋|靴子|靴|帽子|帽|手套|围巾|腰带|领带|项链|发带|面纱|护甲|盔甲|甲|袜子|袜|礼服|校服|睡衣|泳衣)$/;

function outfitCandidate(raw) {
    const text = cleanObject(raw).replace(/[「『“"」』”]/g, '');
    if (!text || text.length > 8) return '';
    if (!/^[一-鿿A-Za-z0-9]+$/.test(text)) return '';
    return WEAR_SUFFIX.test(text) ? text : '';
}

const WEAR = /(穿上|换上|披上|戴上|系上|套上)([^，。；！？\s]{1,12})/g;
const PROMISE = /(答应|承诺|保证|说好|一定会|绝不)/;
const RELATION = /([^，。；！？\s]{1,8}?)(是|成了)([^，。；！？\s]{1,8}?)的(哥哥|姐姐|弟弟|妹妹|父亲|母亲|妈妈|爸爸|主人|奴隶|妻子|丈夫|朋友|仇人|师父|徒弟)/;

function clip(text, limit) {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    return value.length > limit ? value.slice(0, limit) : value;
}


/** Drops trailing particles and punctuation so the same object folds into one slot. */
function cleanObject(text) {
    return String(text || '')
        .replace(/^[「『“\"']|[」』”\"']$/g, '')
        .replace(/[，。；！？、,.;!?）)」』"']+$/g, '')
        .replace(/^(了|着|过)/, '')
        .trim();
}

function sentences(text) {
    // The delimiter stays on the clause: whether a sentence is a question decides if it counts
    // as a promise, and stripping the question mark would turn every question into one.
    const parts = [];
    let current = '';
    for (const character of String(text || '')) {
        current += character;
        if ('。！？!?\n'.includes(character)) {
            if (current.trim()) parts.push(current.trim());
            current = '';
        }
    }
    if (current.trim()) parts.push(current.trim());
    return parts;
}

function emptyLedger() {
    return { updatedAt: 0, from: -1, to: -1, present: [], items: [], wardrobe: [], promises: [], relations: [] };
}

/**
 * First- and second-person pronouns are relative to who is speaking: inside the character's line
 * "you" is the reader. Left unresolved they become two more people in the ledger.
 */
function resolvePerson(person, speaker, fallback) {
    const value = cleanObject(person);
    if (!value) return '';
    if (value === '我' || value === '自己') return speaker || '';
    if (value === '你' || value === '您') return '读者';
    if (['她', '他', '它', '她们', '他们'].includes(value)) return fallback || speaker || value;
    return value;
}

function lastSpeakerBefore(messages, position, names) {
    for (let index = position; index >= 0 && index > position - 4; index -= 1) {
        const name = messages[index] && messages[index].name;
        if (name && names.has(name)) return name;
    }
    return '';
}

/**
 * Walks every message once and folds the explicit state changes into slots. The result is
 * order-dependent by design: the newest value of a slot wins.
 */
function extract(messages) {
    const ledger = emptyLedger();
    const list = Array.isArray(messages) ? messages : [];
    const names = new Set();
    list.forEach(function (message) {
        if (message && message.name) names.add(message.name);
    });
    const items = new Map();
    const wardrobe = new Map();
    const promises = new Map();
    const relations = new Map();
    const present = [];

    list.forEach(function (message, position) {
        const text = String(message && message.text ? message.text : '');
        const speaker = (message && message.name) || '';
        const clauses = sentences(text);

        for (const sentence of clauses) {
            let match;
            GIVE.lastIndex = 0;
            while ((match = GIVE.exec(sentence)) !== null) {
                const item = itemCandidate(match[1]);
                const rawTo = cleanObject(match[3]) || lastSpeakerBefore(list, position, names);
                const to = resolvePerson(rawTo, speaker, lastSpeakerBefore(list, position, names));
                if (!item) continue;
                items.set(item, {
                    name: item,
                    holder: to && to !== item ? to : '',
                    from: position,
                    rule: '给',
                });
            }
            TAKE_OUT.lastIndex = 0;
            while ((match = TAKE_OUT.exec(sentence)) !== null) {
                const item = itemCandidate(match[2]);
                if (!item) continue;
                items.set(item, {
                    name: item,
                    holder: resolvePerson(speaker, speaker),
                    from: position,
                    rule: '拿出',
                });
            }
            PUT_IN.lastIndex = 0;
            while ((match = PUT_IN.exec(sentence)) !== null) {
                const item = itemCandidate(match[2]);
                if (!item) continue;
                const existing = items.get(item);
                items.set(item, {
                    name: item,
                    holder: resolvePerson(speaker, speaker),
                    from: position,
                    rule: existing ? existing.rule : '收起',
                });
            }
            DISCARD.lastIndex = 0;
            while ((match = DISCARD.exec(sentence)) !== null) {
                const item = cleanObject(match[1]);
                if (item) items.delete(item);
            }
            LOSE.lastIndex = 0;
            while ((match = LOSE.exec(sentence)) !== null) {
                const item = cleanObject(match[2]);
                if (!item) continue;
                items.delete(item);
            }
            WEAR.lastIndex = 0;
            while ((match = WEAR.exec(sentence)) !== null) {
                const outfit = outfitCandidate(match[2]);
                if (!outfit || !speaker) continue;
                wardrobe.set(speaker, { who: resolvePerson(speaker, speaker), outfit: outfit, from: position });
            }
            if (
                PROMISE.test(sentence)
                && !/[？?]$/.test(sentence)
                && !/[<>]/.test(sentence)
                && sentence.length <= 40
                && (sentence.includes('我') || Array.from(names).some(function (name) { return sentence.includes(name); }))
            ) {
                promises.set(sentence.slice(0, 16), {
                    text: clip(sentence, 60),
                    by: resolvePerson(speaker, speaker),
                    from: position,
                });
            }
            const relation = RELATION.exec(sentence);
            if (relation) {
                const a = clip(relation[1], 8);
                const b = clip(relation[3], 8);
                const label = relation[4];
                const known = Array.from(names);
                const named = known.some(function (name) { return a.includes(name) || name.includes(a); });
                const namedOther = known.some(function (name) { return b.includes(name) || name.includes(b); });
                if (a && b && a !== b && named && namedOther) {
                    relations.set(a + '|' + b + '|' + label, { a: a, b: b, label: label, from: position });
                }
            }
        }

        if (speaker && !present.includes(speaker)) present.push(speaker);
    });

    const recent = list.slice(-PRESENT_WINDOW);
    const recentSpeakers = [];
    recent.forEach(function (message) {
        const name = (message && message.name) || '';
        if (name && !recentSpeakers.includes(name)) recentSpeakers.push(name);
    });

    ledger.updatedAt = Date.now();
    ledger.from = 0;
    ledger.to = Math.max(list.length - 1, -1);
    // One speaker in the window means the chat is narration, not a scene; naming them adds noise.
    ledger.present = recentSpeakers.length > 1 ? recentSpeakers.slice(-MAX_PRESENT) : [];
    ledger.items = Array.from(items.values()).slice(-MAX_ITEMS);
    ledger.wardrobe = Array.from(wardrobe.values()).slice(-MAX_WARDROBE);
    ledger.promises = Array.from(promises.values()).slice(-MAX_PROMISES);
    ledger.relations = Array.from(relations.values()).slice(-MAX_RELATIONS);
    return ledger;
}

/**
 * The block the model sees. Rendered compactly and cut at the budget: a state line that does not
 * fit is dropped whole, because half a slot reads as a different fact.
 */
function render(ledger, budgetChars, atFloor) {
    if (!ledger) return '';
    const budget = typeof budgetChars === 'number' && budgetChars > 0 ? budgetChars : 420;
    // Newest lines only: the ledger keeps a longer history than the prompt can use, and a state
    // block that lists everything reads like a log instead of "what is true now".
    const tail = function (list, count) {
        return Array.isArray(list) ? list.slice(-count) : [];
    };
    const lines = [];
    const present = tail(ledger.present, 4);
    const items = tail(ledger.items, 6);
    const wardrobe = tail(ledger.wardrobe, 3);
    const promises = tail(ledger.promises, 3);
    const relations = tail(ledger.relations, 3);
    if (present.length) lines.push('在场：' + present.join('、'));
    if (items.length) {
        lines.push(
            '物品：' + items.map(function (item) {
                return item.name + (item.holder ? '（在' + item.holder + '身上）' : '');
            }).join('、'),
        );
    }
    if (wardrobe.length) {
        lines.push('着装：' + wardrobe.map(function (row) { return row.who + '：' + row.outfit; }).join('；'));
    }
    if (promises.length) {
        lines.push('约定：' + promises.map(function (row) { return row.text; }).join('；'));
    }
    if (relations.length) {
        lines.push(
            '关系：' + relations.map(function (row) {
                return row.a + '是' + row.b + '的' + row.label;
            }).join('；'),
        );
    }
    if (!lines.length) return '';
    // Same heading as the units path; a chat that has never been consolidated reads its state
    // from these rules.
    const anchor = typeof atFloor === 'number' && atFloor > 0 ? '（截至第 ' + atFloor + ' 条）' : '';
    lines.unshift('最近一次记录的状态' + anchor + '；最新对话中的变化优先。');
    const kept = [];
    let used = 0;
    for (const line of lines) {
        if (used + line.length + 1 > budget) continue;
        kept.push(line);
        used += line.length + 1;
    }
    if (!kept.length) return '';
    return '<memory-state>\n' + kept.join('\n') + '\n</memory-state>';
}

module.exports = {
    extract: extract,
    render: render,
    cleanObject: cleanObject,
    emptyLedger: emptyLedger,
    MAX_ITEMS: MAX_ITEMS,
};
