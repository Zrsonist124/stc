'use strict';
// A small hand-built lexicon of roleplay vocabulary, used to widen a query so a paraphrase still
// reaches the row that states it.
//
// The retrieval itself is lexical — BM25 over bigrams — and that is what makes it free: no model,
// no vectors, no network. Its weakness is that it only matches the words it was given, so a
// question about where somebody lives never reached the turn that says they are staying at an inn.
// A curated set of synonym groups is the cheapest honest fix: it costs one map lookup per token,
// it is deterministic, and every group is auditable by reading this file.
//
// Every term is exactly two characters on purpose. The tokenizer emits bigrams, so a two-character
// term inside any text always appears as a token, and matching is a set lookup instead of a scan.
// A longer or shorter term would silently never fire.

const GROUPS = [
    { id: 'lodging', terms: ['客栈', '旅店', '客店', '驿站', '住处', '落脚', '投宿', '歇脚', '客房', '住店', '住在', '住下', '住进'] },
    { id: 'leave', terms: ['离开', '告辞', '离去', '出门', '动身', '启程', '走了', '临走', '出走'] },
    // The verbs below happen in every other turn, so they widen a query but may not by themselves
    // make a turn eligible: sharing one of them says almost nothing about relevance.
    { id: 'arrive', weak: true, terms: ['抵达', '赶到', '来到', '到了', '进城'] },
    { id: 'road', terms: ['赶路', '上路', '山道', '小路', '大道', '渡口'] },
    { id: 'dock', terms: ['码头', '渡口', '渡船', '河岸', '岸边', '船家', '靠岸', '上船'] },
    { id: 'key', terms: ['钥匙', '锁匙', '铜锁', '门锁', '锁孔'] },
    { id: 'money', terms: ['银子', '银两', '铜板', '银钱', '盘缠', '钱财', '铜钱', '铜币', '钱币'] },
    { id: 'letter', terms: ['书信', '信件', '手书', '纸条', '字条'] },
    { id: 'promise', terms: ['答应', '承诺', '许诺', '说好', '约定', '应下'] },
    { id: 'betray', terms: ['背叛', '出卖', '反悔', '毁约', '变心'] },
    { id: 'master', terms: ['师父', '师傅', '师尊', '恩师', '师门'] },
    { id: 'disciple', terms: ['徒弟', '弟子', '门徒', '学徒'] },
    { id: 'servant', terms: ['主子', '主人', '仆人', '下人', '丫鬟', '侍从', '奴仆'] },
    { id: 'kin', terms: ['父亲', '母亲', '兄长', '兄弟', '妹妹', '姐姐', '家人', '亲人'] },
    { id: 'enemy', terms: ['仇人', '敌人', '对头', '宿敌'] },
    { id: 'wound', terms: ['受伤', '伤势', '伤口', '流血', '重伤'] },
    { id: 'heal', terms: ['医治', '疗伤', '敷药', '上药', '包扎', '救治'] },
    { id: 'medicine', terms: ['草药', '汤药', '药膏', '药粉', '药材'] },
    { id: 'weapon', terms: ['长剑', '佩剑', '短刀', '匕首', '刀剑', '兵刃'] },
    { id: 'fight', terms: ['打斗', '交手', '厮杀', '动手', '拔剑', '出招'] },
    { id: 'death', terms: ['断气', '咽气', '身亡', '死去', '尸体', '死了'] },
    { id: 'fear', terms: ['害怕', '恐惧', '心惊', '胆寒', '发抖'] },
    { id: 'anger', terms: ['发怒', '动怒', '恼火', '生气', '愤怒'] },
    { id: 'joy', terms: ['高兴', '欢喜', '开心', '欣慰', '笑了'] },
    { id: 'grief', terms: ['难过', '悲伤', '落泪', '哭泣', '眼圈', '伤心'] },
    // Regret is asked about more often than it is written down: the word a reader reaches for and
    // the word the prose uses are different ones. Without a group the question rested on the names
    // in it and nothing else.
    { id: 'regret', terms: ['后悔', '懊悔', '悔恨', '悔意', '愧疚', '自责', '懊恼', '内疚', '遗憾'] },
    { id: 'shame', terms: ['羞耻', '难堪', '尴尬', '丢脸', '羞愧'] },
    { id: 'comfort', terms: ['安慰', '宽慰', '安抚', '劝慰'] },
    { id: 'dawn', terms: ['天亮', '清晨', '一早', '破晓', '晨光', '天光'] },
    { id: 'night', terms: ['深夜', '半夜', '夜里', '入夜', '三更', '天黑'] },
    { id: 'meal', terms: ['吃饭', '用饭', '饭菜', '酒菜', '吃食', '用膳'] },
    { id: 'sleep', terms: ['睡觉', '睡下', '歇息', '过夜', '打盹', '入睡'] },
    { id: 'hurry', terms: ['匆忙', '催促', '催着', '急着', '急急'] },
    { id: 'secret', terms: ['秘密', '隐瞒', '瞒着', '私下', '悄悄'] },
    { id: 'lie', terms: ['说谎', '撒谎', '骗人', '假话', '哄骗'] },
    { id: 'search', terms: ['寻找', '打听', '搜寻', '寻人', '找找'] },
    { id: 'see', weak: true, terms: ['看见', '瞧见', '望见', '见到', '碰上'] },
    { id: 'hand', terms: ['送给', '交给', '递给', '交付', '收下'] },
    { id: 'rain', terms: ['下雨', '雨点', '大雨', '风雪', '起风', '落雨'] },
    { id: 'lamp', terms: ['灯火', '蜡烛', '火把', '油灯', '烛火', '灯笼'] },
    { id: 'voice', weak: true, terms: ['声音', '低声', '喊道', '叫住', '出声', '开口'] },
    // A relation the map can name but the query rarely spells: the pair is the concept.
    { id: 'vow', terms: ['发誓', '立誓', '起誓', '毒誓'] },
    { id: 'rescue', terms: ['救下', '救出', '相救', '搭救', '救命'] },
];

const TERM_TO_GROUPS = new Map();
const GROUPS_BY_ID = new Map();

GROUPS.forEach(function (group) {
    GROUPS_BY_ID.set(group.id, group);
    group.terms.forEach(function (term) {
        if (!TERM_TO_GROUPS.has(term)) TERM_TO_GROUPS.set(term, []);
        const list = TERM_TO_GROUPS.get(term);
        if (list.indexOf(group.id) < 0) list.push(group.id);
    });
});

/** A term widened by a group is worth less than a word the reader actually typed. */
const RELATED_WEIGHT = 0.55;
// How many extra tokens one query may gain. A long query already carries plenty of signal, and
// every added token is budget spent on a guess.
const MAX_EXPANSIONS = 32;

/** The concept groups a set of bigrams touches. */
function conceptsOf(tokens) {
    const out = new Set();
    if (!tokens) return out;
    const iterate = typeof tokens.forEach === 'function' ? tokens : [];
    iterate.forEach(function (token) {
        const groups = TERM_TO_GROUPS.get(token);
        if (!groups) return;
        groups.forEach(function (id) { out.add(id); });
    });
    return out;
}

/** Concepts that may make a turn eligible on their own; the common verbs may not. */
function strongConcepts(concepts) {
    const out = new Set();
    if (!concepts) return out;
    concepts.forEach(function (id) {
        const group = GROUPS_BY_ID.get(id);
        if (group && group.weak !== true) out.add(id);
    });
    return out;
}

/**
 * The terms a concept is spelled with. A node whose text carries any of them shares the concept
 * with the query even when the query's own expansion was capped, so the candidate lookup needs
 * the whole group rather than the tokens the expansion happened to keep.
 */
function termsOf(id) {
    const group = GROUPS_BY_ID.get(id);
    return group ? group.terms : [];
}

/**
 * The tokens a query should be scored with: its own words at full weight, plus the rest of every
 * group those words belong to at a discount.
 */
function expand(tokens) {
    const weights = new Map();
    if (!tokens) return weights;
    const source = typeof tokens.forEach === 'function' ? tokens : [];
    source.forEach(function (token) { weights.set(token, 1); });
    let added = 0;
    for (const token of Array.from(weights.keys())) {
        const groups = TERM_TO_GROUPS.get(token);
        if (!groups) continue;
        for (const id of groups) {
            const group = GROUPS_BY_ID.get(id);
            if (!group) continue;
            for (const term of group.terms) {
                if (weights.has(term) || added >= MAX_EXPANSIONS) continue;
                weights.set(term, RELATED_WEIGHT);
                added += 1;
            }
        }
    }
    return weights;
}

module.exports = {
    GROUPS: GROUPS,
    RELATED_WEIGHT: RELATED_WEIGHT,
    MAX_EXPANSIONS: MAX_EXPANSIONS,
    TERM_TO_GROUPS: TERM_TO_GROUPS,
    conceptsOf: conceptsOf,
    strongConcepts: strongConcepts,
    termsOf: termsOf,
    expand: expand,
};
