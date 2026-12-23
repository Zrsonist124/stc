'use strict';
// The memory switches, read from the options file instead of the environment.
//
// The wrapper hands the core its options once, through `process.env`, when the core starts. For an
// option that decides how a process boots that is right; for a switch the reader flips in the
// console it means the flip does nothing until the app is restarted, and nothing says so. These
// four are read per call instead: the file is small, it is rewritten atomically by the app, and a
// cached read by mtime costs one stat per generation.
//
// When the file is not there — the unit tests, a core started without the wrapper — the caller
// falls back to the environment, which is what those callers did before this module existed.

const fs = require('node:fs');
const path = require('node:path');

const cache = { file: '', mtimeMs: -1, value: null };

/**
 * The parsed options for one core directory, or null when it cannot be read. A file that changes
 * is re-read; a file that fails to parse is treated as absent rather than cached as empty, so a
 * half-written file cannot mute the feature for the rest of the process.
 */
function read(root) {
    if (!root) return null;
    const file = path.join(root, 'tavern-opts.json');
    let stat = null;
    try {
        stat = fs.statSync(file);
    } catch (error) {
        return null;
    }
    if (cache.file === file && cache.mtimeMs === stat.mtimeMs) return cache.value;
    let parsed = null;
    try {
        parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
        return null;
    }
    cache.file = file;
    cache.mtimeMs = stat.mtimeMs;
    cache.value = parsed && typeof parsed === 'object' ? parsed : null;
    return cache.value;
}

/** A number from the file, or undefined when it is missing or not a positive number. */
function number(root, name) {
    const options = read(root);
    if (!options) return undefined;
    const value = options[name];
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
    return value;
}

/** The boolean on the switch, or undefined when the file does not decide it. */
function flag(root, name) {
    const options = read(root);
    if (!options || typeof options[name] !== 'boolean') return undefined;
    return options[name];
}

/**
 * One switch: the file decides, the environment answers only when the file says nothing. The env
 * argument exists so a test can describe a start without touching the real process.
 */
function switchOn(root, name, envName, fallback, env) {
    const fromFile = flag(root, name);
    if (fromFile !== undefined) return fromFile;
    const source = env || process.env;
    const raw = source[envName];
    if (raw === undefined) return fallback;
    return raw === '1';
}

/**
 * The four memory switches as one answer, because three of them are not independent: the reaction
 * layer asks the model for a state tag with every reply, so it needs the feature on and agent
 * takeover on before its own switch means anything.
 */
function state(root, env) {
    const memory = switchOn(root, 'chatMemory', 'STCTRL_CHAT_MEMORY', true, env);
    const agent = switchOn(root, 'chatMemoryAgent', 'STCTRL_CHAT_MEMORY_AGENT', false, env);
    const ghost = switchOn(root, 'chatMemoryGhost', 'STCTRL_CHAT_MEMORY_GHOST', false, env);
    const reaction = memory && agent &&
        switchOn(root, 'chatMemoryReaction', 'STCTRL_CHAT_MEMORY_REACTION', true, env);
    return { memory: memory, agent: agent, ghost: ghost, reaction: reaction };
}

module.exports = { read: read, flag: flag, number: number, switchOn: switchOn, state: state };
