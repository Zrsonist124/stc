function clipLine(value, cap) { const t = typeof value === 'string' ? value : ''; return t.length > cap ? t.slice(0, cap) + '…' : t; }
'use strict';
// The core's memory mount: the patched core asks for a block to inject, and reports a deleted
// chat so its sidecar can go with it. Nothing else is exposed from here.

const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const reader = require('./reader.cjs');
const injection = require('./injection.cjs');
const { chatFileName, injectIntoMessages } = reader;
const scan = require('./scan.cjs');
const archive = require('./archive.cjs');
const store = require('./store.cjs');
const stateStore = require('./state.cjs');
const reaction = require('./reaction.cjs');
const ghost = require('./ghost.cjs');
const retrieval = require('./retrieval.cjs');
const semantic = require('./semantic.cjs');
const ledger = require('./ledger.cjs');
const coreOpts = require('./core-opts.cjs');
const { weighPrompt, roomFor } = require('./weigh.cjs');

const RUNTIME_VERSION = '2.0.0';
// Used when the core's own settings cannot be read. The smallest window in common use, so a chat
// that fills it stops getting a block before any provider refuses the request.
const FALLBACK_PROMPT_TOKENS = 128000;
const FALLBACK_REPLY_TOKENS = 4096;
// The core directory, one level up from this file, is where the app writes its options.
const CORE_ROOT = path.join(__dirname, '..');

/**
 * The switches, live.
 *
 * The options file is what the console writes; the environment is what the wrapper copied into it
 * at start. Reading the file first means flipping a switch takes effect on the next generation
 * instead of after a restart, and the environment stays as a fallback for a core started without
 * the wrapper (and for the tests).
 */
const switches = () => coreOpts.state(CORE_ROOT);

// Ghosting rewrites the prompt's history, so it ships behind its own switch and stays off until
// the reader turns it on; the reaction layer is part of the memory feature itself and needs the
// model call it rides on.
const memoryEnabled = () => switches().memory;

/**
 * The prompt budget the core is working to, and what the messages already spend.
 *
 * The core trims the history to its own ceiling and hands the result over; the block is appended
 * afterwards, so nothing has counted it. A chat that fills the window to the last token therefore
 * overflowed the moment the block went in — the provider refused the whole request, and the reply
 * the reader was waiting for never happened.
 */
function contextLimits(dataRoot) {
    // The sidecar data sits beside the user data, so the siblings are the reliable route when the
    // core has been unpacked somewhere other than the directory this file lives in.
    const candidates = [
        path.join(dataRoot, '..', 'default-user', 'settings.json'),
        path.join(CORE_ROOT, 'data', 'default-user', 'settings.json'),
    ];
    for (const file of candidates) {
        try {
            const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
            const oai = settings && settings.oai_settings;
            const maxContext = Number(oai && oai.openai_max_context);
            if (!Number.isFinite(maxContext) || maxContext <= 0) continue;
            const maxTokens = Number(oai && oai.openai_max_tokens);
            return {
                promptTokens: maxContext,
                replyTokens: Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 0,
            };
        } catch (error) {
            /* try the next one */
        }
    }
    // Neither path was readable, which happens when the core keeps its user data inside a private
    // directory. Assume the smallest window the providers on offer use: over-reserving costs a
    // block that could have fitted, while guessing high costs the whole reply.
    return { promptTokens: FALLBACK_PROMPT_TOKENS, replyTokens: FALLBACK_REPLY_TOKENS };
}

const ghostEnabled = () => switches().ghost;
const reactionEnabled = () => switches().reaction;

function dataDirOf(dataRoot) {
    return path.join(dataRoot, 'stctrl-chat-memory');
}

/**
 * What the newest reply itself says changed, read by rules rather than by the model.
 *
 * Small models routinely ignore the state protocol: on a real deepseek-flash chat the reply came
 * back as pure prose and the tag never appeared. The rule ledger already recognises explicit
 * hand-overs, promises and relation statements with precision-first patterns, so the same
 * message can keep the store moving without a second call or a stronger model. Only the slots
 * with an explicit verb are taken; presence and place need of the scene, not one line.
 */
function rulePatch(text, speaker) {
    const lines = String(text || '').split(/\n+/).filter(Boolean);
    if (!lines.length) return null;
    const extracted = ledger.extract(lines.map(function (line) {
        return { text: line, name: speaker || '' };
    }));
    const patch = {};
    if (extracted.items.length) {
        patch.items = extracted.items.map(function (item) {
            return { name: item.name, holder: item.holder };
        });
    }
    if (extracted.promises.length) {
        patch.promises = extracted.promises.map(function (row) { return { text: row.text }; });
    }
    if (extracted.relations.length) {
        patch.relations = extracted.relations.map(function (row) {
            return { a: row.a, b: row.b, label: row.label };
        });
    }
    return Object.keys(patch).length ? patch : null;
}

async function createMemoryRouter(options) {
    const dataRoot = typeof options?.databasePath === 'string'
        ? path.dirname(options.databasePath)
        : (typeof options?.dataRoot === 'string' ? options.dataRoot : null);
    const router = express.Router();
    let lastInjection = null;
    let lastReaction = null;
    // When the answer left, when the provider spoke, and when it said the first word worth
    // reading. The three split a slow first character into "our work", "the provider's queue" and
    // "the model thinking" — three different problems with three different answers.
    let answerAt = null;

    /**
     * The request as numbers: what it spends, what filled it, and what the window has left.
     *
     * One function so every exit writes the same shape. A trace that says only "nothing was
     * added" reads exactly like "the hook never ran", and the turns worth explaining are the ones
     * where a block was refused.
     */
    function readShape(messages) {
        const limits = contextLimits(dataRoot);
        const weighed = weighPrompt(messages);
        return {
            limits: limits,
            spent: weighed.tokens,
            compose: weighed.parts,
            room: roomFor(limits, weighed.tokens),
        };
    }

    /**
     * When the answer left, spoke, and finished — written beside what was sent.
     *
     * A slow first character has three possible owners: the block assembled here, the provider's
     * queue, or the model thinking before it says anything. The console can only point at the
     * right one when the three are timed apart.
     */
    function noteAnswerTiming() {
        if (!answerAt || !lastInjection) return;
        const base = answerAt.sentAt || Date.now();
        lastInjection.answer = {
            firstByte: answerAt.upstreamAt ? answerAt.upstreamAt - base : null,
            firstText: answerAt.textAt ? answerAt.textAt - base : null,
            done: Date.now() - base,
        };
        try {
            fs.writeFileSync(
                path.join(dataDirOf(dataRoot), 'last-injection.json'),
                JSON.stringify(lastInjection),
            );
        } catch (error) { /* tracing must never break the reply */ }
    }

    /**
     * What the provider said when it refused the request, kept beside what was sent.
     *
     * One file then answers both halves of a failed turn: how big the request was and which limit
     * it hit. The page still decides how to say it — this is the sentence, not the wording.
     */
    function noteProviderFailure(fileName, status, detail) {
        const at = Date.now();
        const previous = lastInjection && lastInjection.chat === fileName
            ? lastInjection
            : { chat: fileName, chars: 0, excerpts: 0, at: at };
        lastInjection = Object.assign({}, previous, {
            providerError: { status: Number(status) || 0, detail: String(detail || ''), at: at },
        });
        try {
            fs.writeFileSync(
                path.join(dataDirOf(dataRoot), 'last-injection.json'),
                JSON.stringify(lastInjection),
            );
        } catch (error) { /* tracing must never break the reply */ }
        console.warn('[chat-memory] provider refused ' + status + ': '
            + String(detail || '').slice(0, 160));
    }

    router.use((request, response, next) => {
        response.setHeader('Cache-Control', 'no-store');
        next();
    });

    // The health line is what makes "which build is running" answerable from a log without
    // opening a file; the console does not read it.
    router.get('/health', (request, response) => {
        response.send({
            ok: true,
            runtime: RUNTIME_VERSION,
            dataRoot: dataRoot,
            lastInjection: lastInjection,
            lastReaction: lastReaction,
        });
    });

    // Which source would answer for vectors, and whether it is answering now. The console shows
    // this line because "the model is not there" and "the model is fine and the question is
    // simply a paraphrase" look identical from the outside otherwise.
    router.get('/recall', async (request, response) => {
        const on = semantic.enabled(CORE_ROOT);
        const info = on ? await semantic.describe(CORE_ROOT) : { source: 'none' };
        response.send(Object.assign({ ok: true, enabled: on }, info));
    });

    return {
        router,
        /**
         * Called by the patched core just before a generation request goes out. Returns whether
         * anything was added to the prompt.
         *
         * The block has two halves with different jobs: the summary keeps the arc, the excerpts
         * answer "which turn said this". Measured on real chats the summary is about 0.2% of the
         * transcript, so a detail question can only be answered by the turns themselves; the
         * excerpts are local lexical matches and cost nothing.
         */
        async augmentGenerateRequest(request) {
            // Times of each stage, written with the trace. Which part of the work costs the reader
            // seconds is not visible from the outside: the block can be empty and the wait still
            // real.
            const startedAt = Date.now();
            let prefetchMs = 0;
            let buildMs = 0;
            const traceSkip = function (reason) {
                // The chat name alone does not identify a chat, and the scheduler that reads this
                // trace needs both halves to pick the right one.
                const traceCharacter = reader.characterIdOf(
                    request?.body?.stctrl_chat?.avatarUrl
                    || request?.body?.stctrl_chat?.avatar_url,
                );
                lastInjection = {
                    chat: typeof request?.body?.stctrl_chat?.fileName === 'string'
                        ? request.body.stctrl_chat.fileName : '',
                    character: traceCharacter,
                    chars: 0, excerpts: 0, at: Date.now(), skipped: reason,
                };
                // A skip still has a shape, and the skips are the cases worth reading: memory
                // switched off for this chat, or a prompt already over the window. Leaving the
                // numbers out here meant the page had nothing to say exactly when the reader
                // opened it to find out why the reply failed.
                try {
                    // Only when the feature is on: with the master switch off nothing will read
                    // these numbers, and weighing a long request on every turn to write them down
                    // is work done for nobody.
                    if (dataRoot && memoryEnabled()) {
                        const shape = readShape(request?.body?.messages);
                        lastInjection.spent = shape.spent;
                        lastInjection.compose = shape.compose;
                        lastInjection.limits = shape.limits;
                        lastInjection.room = shape.room.roomChars;
                    }
                } catch (shapeError) {
                    // A trace without numbers still beats no trace.
                }
                try {
                    fs.writeFileSync(
                        path.join(dataRoot, 'stctrl-chat-memory', 'last-injection.json'),
                        JSON.stringify(lastInjection),
                    );
                } catch (e) { /* tracing must never break the prompt */ }
                return false;
            };
            // Set by the ghost branch and called by every exit that sends no block: the strip
            // runs before the block exists, so a block that never arrives would leave the old
            // turns gone and nothing in their place. Declared out here so the catch can undo it
            // too.
            let unghost = function () {};
            try {
                // The master switch, honoured here rather than only in the environment it was
                // copied from: with it off the reader asked for no memory in the prompt at all,
                // and a stale copy of the flag still injected every time.
                if (!memoryEnabled()) return traceSkip('memory-disabled');
                if (!dataRoot) return traceSkip('no-data-root');
                const fileName = chatFileName(request?.body?.stctrl_chat);
                if (!fileName) return traceSkip('no-chat-scope');
                // Which character this turn belongs to. The tavern names chat files by date, so
                // two characters can own the same name; the avatar is what tells them apart.
                const characterId = reader.characterIdOf(
                    request?.body?.stctrl_chat?.avatarUrl
                    || request?.body?.stctrl_chat?.avatar_url,
                );
                const messages = request?.body?.messages;
                // A shallow copy is enough: the strip builds a new array and never edits the
                // message objects, and every path that calls unghost() is one where injection
                // did not run.
                const beforeGhost = Array.isArray(messages) ? messages.slice() : null;
                let ghostRemoved = 0;
                unghost = function () {
                    if (ghostRemoved > 0 && beforeGhost) {
                        request.body.messages = beforeGhost;
                        ghostRemoved = 0;
                    }
                };
                // The per-chat switch. Off means nothing from this chat's archive is carried into
                // the prompt, so it is checked before the ghost branch: that branch rewrites the
                // prompt, and returning after it would leave the old turns stripped with no block
                // in their place.
                let chatRow = null;
                try {
                    chatRow = reader.findChatRow(dataRoot, fileName, characterId);
                    if (chatRow && store.readState(dataDirOf(dataRoot), chatRow).disabled) {
                        return traceSkip('chat-disabled');
                    }
                } catch (switchError) {
                    // A state file that cannot be read is not a reason to stop injecting.
                }
                if (ghostEnabled() && Array.isArray(messages)) {
                    const row = chatRow;
                    const index = retrieval.indexFor(dataRoot, fileName, { characterId: characterId });
                    if (row && index) {
                        const chatState = store.readState(dataDirOf(dataRoot), row);
                        const stripped = ghost.stripSeen(messages, index.messages, chatState.lastIndex);
                        ghostRemoved = stripped.removed;
                        if (stripped.removed > 0) {
                            request.body.messages = stripped.messages;
                        }
                    }
                }
                // Short-term heat from the previous turns of this conversation: the map built
                // for the last question decides which anchors start easier on this one, so a
                // thread of questions keeps its own small world instead of starting cold.
                let hotRow = null;
                let hotState = null;
                try {
                    hotRow = chatRow;
                    if (hotRow) hotState = store.readState(dataDirOf(dataRoot), hotRow);
                } catch (heatError) {
                    // Heat is an optimization; a missing state file must not fail the injection.
                }
                // What the request spends, and what the window can still take once the reply and
                // the margin are held back. The core trims the history to its own context length,
                // so this ceiling is the same number the core worked to.
                const shape = readShape(request.body.messages);
                const limits = shape.limits;
                const weighed = { parts: shape.compose };
                const spentTokens = shape.spent;
                const crowded = shape.room.crowded;
                const roomChars = shape.room.roomChars;
                // Nothing will be added, so the recall pass is skipped whole. It is the only await
                // between the press and the model call; running it to then throw the result away
                // is seconds of the reader's wait spent on nothing.
                if (roomChars <= 0) {
                    unghost();
                    lastInjection = {
                        chat: fileName,
                        character: characterId,
                        chars: 0,
                        excerpts: 0,
                        at: Date.now(),
                        skipped: crowded ? 'prompt-full' : 'no-room',
                        spent: spentTokens,
                        compose: weighed.parts,
                        limits: limits,
                        crowded: crowded,
                        room: roomChars,
                    };
                    try {
                        fs.writeFileSync(
                            path.join(dataRoot, 'stctrl-chat-memory', 'last-injection.json'),
                            JSON.stringify(lastInjection),
                        );
                    } catch (e) { /* tracing must never break the prompt */ }
                    return false;
                }
                // Vectors for this question, before the block is assembled: the ranking itself
                // is synchronous and cannot wait for a socket. This is the only await between
                // the reader pressing send and the model being called, so it is bounded — the
                // prefetch returns whatever finished inside its deadline and the lexical
                // ranking stands on its own when nothing did.
                const prefetchAt = Date.now();
                try {
                    await injection.prefetchRecall({
                        dataRoot: dataRoot,
                        fileName: fileName,
                        messages: request.body.messages,
                        coreRoot: CORE_ROOT,
                        characterId: characterId,
                    });
                } catch (semanticError) {
                    // Recall must never be the reason a reply fails.
                }
                prefetchMs = Date.now() - prefetchAt;
                const buildAt = Date.now();
                const built = injection.buildBlock({
                    dataRoot: dataRoot,
                    fileName: fileName,
                    messages: request.body.messages,
                    promptTokens: request?.body?.stctrl_prompt_tokens,
                    // How much of the prompt is still free. Zero or less means the history alone
                    // fills the window, and a block added now is a refused request.
                    roomChars: roomChars,
                    // The configured ceiling, if the reader set one. Zero means "whatever the
                    // window allows", which is the default and what the budget tests cover.
                    budgetChars: coreOpts.number(CORE_ROOT, 'chatMemoryBudget'),
                    characterId: characterId,
                    reaction: reactionEnabled(),
                    hot: hotState && hotState.hot ? hotState.hot : {},
                });
                buildMs = Date.now() - buildAt;
                if (!built.block) {
                    unghost();
                    // An empty block is a real observation, not a non-event: full memory
                    // coverage (waterline + recent tail) or a fresh chat both land here, and
                    // a trace that stays silent reads as "injection never ran".
                    lastInjection = {
                        chat: fileName,
                        character: characterId,
                        chars: 0,
                        excerpts: 0,
                        at: Date.now(),
                        empty: true,
                        // Nothing went in, but the request still has a shape, and a reader whose
                        // request was refused for length needs the same numbers either way.
                        spent: spentTokens,
                        compose: weighed.parts,
                        limits: limits,
                    };
                    try {
                        fs.writeFileSync(
                            path.join(dataRoot, 'stctrl-chat-memory', 'last-injection.json'),
                            JSON.stringify(lastInjection),
                        );
                    } catch (e) { /* tracing must never break the prompt */ }
                    return false;
                }
                // Usage-driven reinforcement: the rows this prompt carried count as used, which
                // is how later prompts know which memories kept earning their place. A failure
                // here must never break the injection itself.
                try {
                    // The row (not the name) is what the store wants, and the dir is the memory
                    // root's own folder — the ghost branch above keeps both scoped inside, and
                    // consolidation may have advanced since anyway.
                    const usedRow = hotRow || reader.findChatRow(dataRoot, fileName, characterId);
                    if (usedRow) {
                        const freshState = hotState || store.readState(dataDirOf(dataRoot), usedRow);
                        const usedFloor = freshState.lastIndex;
                        store.touchEntries(dataDirOf(dataRoot), usedRow, built.injectedEntries, usedFloor);
                        // Decay the whole map, then light up what this question actually used:
                        // anchors full, associated rows at a third. Old heat fades after a few
                        // turns, which is what keeps the map "temporary".
                        const nextHot = {};
                        const previous = freshState.hot && typeof freshState.hot === 'object'
                            ? freshState.hot
                            : {};
                        Object.keys(previous).forEach(function (id) {
                            const cooled = Number(previous[id]) * 0.55;
                            if (cooled > 0.05) nextHot[id] = cooled;
                        });
                        (built.networkAnchors || []).forEach(function (id) { nextHot[id] = 1; });
                        (built.networkNodes || []).forEach(function (node) {
                            if (node.depth > 0 && (nextHot[node.id] || 0) < 0.4) nextHot[node.id] = 0.4;
                        });
                        const keptIds = Object.keys(nextHot)
                            .sort(function (a, b) { return nextHot[b] - nextHot[a]; })
                            .slice(0, 40);
                        const pruned = {};
                        keptIds.forEach(function (id) { pruned[id] = nextHot[id]; });
                        store.writeState(dataDirOf(dataRoot), usedRow, Object.assign({}, freshState, {
                            hot: pruned,
                        }));
                    }
                } catch (reinforceError) {
                    // Counted reinforcement is a preference signal, not a fact the prompt needs.
                }
                const injected = injectIntoMessages(request.body.messages, built.block);
                // No user turn to attach the block to: the prompt would go out shorter with no
                // memory in it, which is the one trade this switch is not allowed to make.
                if (!injected) unghost();
                lastInjection = {
                    chat: fileName,
                    character: characterId,
                    chars: injected ? built.chars : 0,
                    // What the block was allowed to spend, as opposed to what it spent: the page
                    // shows the ceiling next to the "automatic" setting, and only this turn can
                    // know it.
                    budget: injected ? built.budget : 0,
                    excerpts: injected ? built.excerpts : 0,
                    summary: injected ? built.summary : false,
                    state: injected ? built.state : false,
                    stateSource: injected ? built.stateSource : null,
                    ghosted: ghostRemoved,
                    at: Date.now(),
                    // The block itself, and what each part of it spent. Reading what the model
                    // was actually handed is the only way to tell a retrieval miss from a model
                    // that had the row and ignored it — the two look identical from the answer.
                    block: injected ? String(built.block || '').slice(0, 12000) : '',
                    sections: injected && Array.isArray(built.sections) ? built.sections : [],
                    blockTruncated: injected ? String(built.block || '').length > 12000 : false,
                    ms: { total: Date.now() - startedAt, prefetch: prefetchMs,
                        build: buildMs, read: built.readMs || null },
                    // What the budget was worked out from. Without these three numbers a block that
                    // went in too large cannot be told from one that was allowed by a wrong reading.
                    room: typeof roomChars === 'number' ? roomChars : null,
                    spent: spentTokens,
                    compose: weighed.parts,
                    limits: limits,
                    crowded: crowded,
                    // Hit trace: which rows earned their place in this prompt, with the first
                    // line of each so a hit can be judged without opening the archive.
                    hits: injected && Array.isArray(built.injectedHits)
                        ? built.injectedHits.slice(0, 24)
                        : [],
                    hitsEvents: injected && Array.isArray(built.injectedEventHits)
                        ? built.injectedEventHits.slice(0, 8)
                        : [],
                    networkSize: injected && Array.isArray(built.networkNodes)
                        ? built.networkNodes.length
                        : 0,
                    // The time word the line carried, when one was understood: a question about
                    // yesterday that still came back with a fact from the first week is a
                    // different bug from one that never parsed the cue at all.
                    timeCue: injected ? (built.timeCue || '') : '',
                };
                try {
                    fs.writeFileSync(
                        path.join(dataRoot, 'stctrl-chat-memory', 'last-injection.json'),
                        JSON.stringify(lastInjection),
                    );
                } catch (writeError) { /* a missing directory must not fail the generation */ }
                console.info(
                    '[chat-memory] chat=' + fileName + ' injected=' + lastInjection.chars
                    + ' excerpts=' + lastInjection.excerpts,
                );
                // The clock the answer's own timings are measured from: everything before this
                // is ours, everything after it is the provider's.
                answerAt = { sentAt: Date.now(), upstreamAt: 0, textAt: 0 };
                return injected;
            } catch (error) {
                // A throw between the strip and the block is the same loss as an empty block.
                unghost();
                console.warn('[chat-memory] injection failed:', error.message);
                // The failure is written to the trace as well. An untouched trace reads exactly
                // like "the hook never ran", which sends the next investigation to the wrong
                // layer.
                try {
                    fs.writeFileSync(
                        path.join(dataRoot, 'stctrl-chat-memory', 'last-injection.json'),
                        JSON.stringify({ failed: true, error: error.message, at: Date.now() }),
                    );
                } catch (traceError) { /* tracing must never mask the failure */ }
                return false;
            }
        },
        /**
         * Chat saves are not indexed any more: memory is written by the offline pass, which reads
         * the chat file itself. Kept as a resolved promise because the core calls it and expects
         * one; rejecting would log a failure for something that is simply not needed.
         */
        syncFromRequest() {
            return Promise.resolve();
        },
        /** A deleted chat takes its memory with it. */
        deleteChatFromRequest(request, scope) {
            try {
                if (!dataRoot) return Promise.resolve();
                const fileName = (scope && (scope.fileName || scope.chatId))
                    || chatFileName(request?.body?.stctrl_chat)
                    || chatFileName(request?.body?.chat);
                if (!fileName) return Promise.resolve();
                // The scope is captured before the file is removed, and the key is derived from it
                // rather than from a rescan: after the delete the chat is gone (so the scan finds
                // nothing and the archive is orphaned), and a same-named chat under another
                // character would be found instead — deleting someone else's memory.
                const characterId = reader.characterIdOf(scope && scope.avatarUrl);
                if (characterId) {
                    const bare = fileName.replace(/\.jsonl$/i, '');
                    const keys = [
                        store.chatKey(characterId, bare + '.jsonl'),
                        store.chatKey(characterId, bare),
                    ];
                    keys.forEach(function (key) { archive.deleteChatFiles(dataRoot, key); });
                    return Promise.resolve();
                }
                // The sidecars live under <core>/data/stctrl-chat-memory; the chats live under
                // <core>/data/default-user/chats, so the scan root is the data directory.
                const chats = scan.listChats(path.dirname(dataRoot) === dataRoot
                    ? dataRoot
                    : dataRoot.replace(/[\/]data$/, ''));
                const target = chats.find(function (chat) {
                    return chat.fileName === fileName || chat.chatId === fileName;
                });
                if (!target) return Promise.resolve();
                archive.deleteChatFiles(dataRoot, target.key);
                return Promise.resolve();
            } catch (error) {
                return Promise.resolve();
            }
        },
        /**
         * A renamed chat keeps its memory.
         *
         * The key is a hash of the chat's name, so the file rename alone strands the archive: the
         * chat comes back empty and the old file stays on disk with nothing pointing at it. The
         * core hands over both names here, which is the only moment the link can be carried
         * across. A name it cannot resolve is left alone on purpose — attaching the wrong history
         * to a chat is worse than starting one.
         */
        renameChatInMemory(request, sanitizedNames) {
            try {
                if (!dataRoot) return Promise.resolve();
                const body = (request && request.body) || {};
                archive.adoptRename(dataRoot, {
                    original: chatFileName(body.original_file),
                    renamed: chatFileName(body.renamed_file),
                    // A core that predates this argument passes nothing, and the typed names are
                    // then the best guess available.
                    sanitized: sanitizedNames,
                    avatar: body.avatar_url,
                });
                return Promise.resolve();
            } catch (error) {
                return Promise.resolve();
            }
        },
        // Telemetry the retrieval engine used for its prompt-cache accounting. Nothing reads it
        // now; the calls stay because the patched core makes them.
        notePromptPrefix() {},
        /**
         * The core hands over the response object every provider answer is written through. The
         * tee reads the assembled reply once it closes and folds the trailing state-update tag
         * into the units store, so each generation acts as its own state consolidation. The
         * reply itself is forwarded untouched.
         *
         * It also keeps the provider's own words when the request was refused: the page shows
         * only the status line, and "Bad Request" names no limit, no number and no field.
         */
        noteProviderResponse(response, requestBody) {
            if (!dataRoot) return;
            const fileName = chatFileName(requestBody?.stctrl_chat)
                || chatFileName(requestBody?.chat);
            if (!fileName) return;
            const wantsReaction = reactionEnabled();
            reaction.attach(response, function (text) {
                const status = Number(response && response.statusCode) || 0;
                // The reply is whole by now, so its own timings can be written before anything
                // else in this callback decides whether to act on it.
                if (!answerAt) answerAt = { sentAt: 0, upstreamAt: 0, textAt: 0 };
                if (!answerAt.textAt && /"content"\s*:\s*"/.test(text)) answerAt.textAt = Date.now();
                noteAnswerTiming();
                if (status >= 400) {
                    noteProviderFailure(fileName, status, reaction.failureText(text));
                    return;
                }
                if (!wantsReaction) return;
                const characterId = reader.characterIdOf(
                    requestBody?.stctrl_chat?.avatarUrl || requestBody?.stctrl_chat?.avatar_url,
                );
                const row = reader.findChatRow(dataRoot, fileName, characterId);
                if (!row) return;
                let floorHint = 0;
                try {
                    const index = retrieval.indexFor(dataRoot, fileName, { characterId: characterId });
                    if (index) floorHint = index.messages.length;
                } catch (error) { /* a missing index only makes the floor coarse */ }
                const dataDir = dataDirOf(dataRoot);
                const tagPatch = reaction.parseLast(text);
                const parsed = tagPatch || rulePatch(reaction.assistantText(text), row.characterId);
                if (!parsed) {
                    lastReaction = { chat: fileName, changed: 0, at: Date.now() };
                    return;
                }
                const source = tagPatch ? 'reaction' : 'rule';
                // A rewrite is decided by the file's content, not by how many units it holds: a
                // refined value, a support count and a closed slot all leave the count the same,
                // and the old length check dropped every one of those writes.
                const outcome = stateStore.applyAndStore(dataDir, row, parsed, floorHint, source);
                lastReaction = {
                    chat: fileName,
                    changed: outcome.added,
                    source: source,
                    at: Date.now(),
                };
            // A reply nobody is going to parse does not need to be kept whole to learn that the
            // request was refused.
            }, wantsReaction ? undefined : { limit: 2048 });
        },
        noteUpstreamFirstByte() {
            // The provider's first byte: what is left after this is the model writing, not the
            // request queueing.
            if (answerAt && !answerAt.upstreamAt) answerAt.upstreamAt = Date.now();
        },
        close() {
            return Promise.resolve();
        },
    };
}

module.exports = { createMemoryRouter, RUNTIME_VERSION };
