'use strict';
// Traits the slots cannot hold. A fear of thunder, a bad arm, no spicy food: none of them is a
// place, a holder or a promise, so no slot ever closes them and no supersession touches them. They
// live in the entry
// list, where they only reach the prompt if that entry happens to score on the current turn — and
// a trait is exactly the kind of thing a turn does not ask for by name.
//
// Reading them back out is a rule pass, not a model call: the entries already say it, and a
// per-turn persona call would bill the reader for a restatement. The clause is kept as written;
// a paraphrase here would be a claim the chat never made.

const MAX_TRAIT_CHARS = 14;
const MAX_TRAITS = 2;
// Ordered so a longer, more specific marker wins over a prefix of itself.
const MARKERS = [
    '害怕', '受不了', '不敢', '不会', '不能', '从不', '总是', '习惯', '擅长', '偏爱', '忌讳',
    '怕', '喜欢', '讨厌',
];
const TAIL = /[\s、，。；：,;:!?…·—“”‘’「」『』（）()《》【】]+$/u;

function clausesOf(text) {
    return String(text || '')
        .split(/[，。；！？,;!?\n]/)
        .map(function (clause) { return clause.trim(); })
        .filter(Boolean);
}

/**
 * One short trait per named person. Names come from the state block, so only people on stage get
 * a trait line; a closed or retired entry contributes nothing.
 */
function traits(entries, names) {
    const found = new Map();
    const wanted = (Array.isArray(names) ? names : []).filter(Boolean);
    if (!wanted.length) return found;
    const list = (Array.isArray(entries) ? entries : []).filter(function (entry) {
        return entry && entry.retired !== true && typeof entry.text === 'string';
    });
    for (const name of wanted) {
        const collected = [];
        for (const entry of list) {
            if (entry.text.indexOf(name) < 0) continue;
            for (const clause of clausesOf(entry.text)) {
                if (clause.indexOf(name) < 0) continue;
                let trait = '';
                for (const marker of MARKERS) {
                    const at = clause.indexOf(marker);
                    if (at < 0) continue;
                    trait = clause.slice(at).replace(TAIL, '');
                    if (trait.length >= 3) break;
                    trait = '';
                }
                if (!trait) continue;
                trait = trait.slice(0, MAX_TRAIT_CHARS).replace(TAIL, '');
                if (trait.length < 3) continue;
                if (collected.indexOf(trait) < 0) collected.push(trait);
                if (collected.length >= MAX_TRAITS) break;
            }
            if (collected.length >= MAX_TRAITS) break;
        }
        if (collected.length) found.set(name, collected.join('；'));
    }
    return found;
}

module.exports = {
    traits: traits,
    MAX_TRAIT_CHARS: MAX_TRAIT_CHARS,
    MAX_TRAITS: MAX_TRAITS,
};
