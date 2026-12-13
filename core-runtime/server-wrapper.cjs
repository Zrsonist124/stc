// Wrapper to polyfill Node.js compiled without ICU support.

// 0.0 Debug: unrestrict console+util inspection limits (Luker backport)
(function() {
    var util = require('util');
    util.inspect.defaultOptions.maxArrayLength = null;
    util.inspect.defaultOptions.maxStringLength = null;
    util.inspect.defaultOptions.depth = 4;
})();

// 0. Tee console to log file (all levels)
(function() {
    var fs = require('fs');
    var util = require('util');
    var logFile = __dirname + '/../tavern-server.log';
    try {
        var logStream = fs.createWriteStream(logFile, { flags: 'w' });
        logStream.write('=== ST-Ctrl session ' + new Date().toISOString() + ' ===\n');
        var orig = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug };
        function w(args) { try { logStream.write(util.format.apply(null, args)+'\n'); } catch(_) {} }
        // Tee console → log file ONLY (no stdout forward). stdout is captured
        // by node-bridge's reader thread and appended to the SAME file, so
        // forwarding to stdout would double-write every line.
        console.log   = function() { w(arguments); };
        console.error = function() { w(arguments); };
        console.warn  = function() { w(arguments); };
        console.info  = function() { w(arguments); };
        console.debug = function() { w(arguments); };
    } catch(e) {}
})();

// 0.1 Stub Intl API (missing when Node.js is compiled without ICU)
if (!globalThis.Intl) {
    globalThis.Intl = {
        DateTimeFormat: function(locale, options) {
            return {
                format: function(date) { return String(date); },
                formatRange: function(a, b) { return String(a) + ' - ' + String(b); },
                resolvedOptions: function() { return { locale: locale || 'en', timeZone: 'UTC' }; },
            };
        },
        NumberFormat: function(locale, options) {
            return {
                format: function(n) { return String(n); },
                resolvedOptions: function() { return { locale: locale || 'en' }; },
            };
        },
        Collator: function(locale, options) {
            return { compare: function(a, b) { return String(a).localeCompare(String(b)); } };
        },
        PluralRules: function(locale, options) {
            return { select: function(n) { return 'other'; } };
        },
        RelativeTimeFormat: function(locale, options) {
            return { format: function(n, unit) { return String(n) + ' ' + unit; } };
        },
        ListFormat: function(locale, options) {
            return { format: function(list) { return list.join(', '); } };
        },
        DisplayNames: function(locale, options) {
            return { of: function(code) { return code; } };
        },
        getCanonicalLocales: function(locales) { return Array.isArray(locales) ? locales : [locales]; },
        supportedValuesOf: function() { return []; },
    };
}

// 1. Monkey-patch TextDecoder to strip the unsupported "fatal" option.
const OrigTextDecoder = globalThis.TextDecoder;
globalThis.TextDecoder = function (encoding, options) {
    if (options && options.fatal !== undefined) {
        options = Object.assign({}, options, { fatal: false });
    }
    return new OrigTextDecoder(encoding, options);
};
Object.setPrototypeOf(globalThis.TextDecoder, OrigTextDecoder);
globalThis.TextDecoder.prototype = OrigTextDecoder.prototype;

// 2. Monkey-patch RegExp constructor to strip Unicode property escapes
//    (handles dynamic regex creation via new RegExp(pattern, flags))
const OrigRegExp = globalThis.RegExp;
try {
    // Quick test: does this engine support \p{...}?
    new OrigRegExp('\\p{L}', 'u');
} catch (_noIcu) {
    globalThis.RegExp = function (pattern, flags) {
        if (typeof pattern === 'string') {
            // Remove \p{XXX} Unicode property escapes
            pattern = pattern.replace(/\\p\{[A-Za-z_]+\}/g, '');
            // Remove /u flag since Unicode properties were stripped
            if (typeof flags === 'string') {
                flags = flags.replace(/u/g, '');
            }
        }
        return new OrigRegExp(pattern, flags);
    };
    Object.setPrototypeOf(globalThis.RegExp, OrigRegExp);
    globalThis.RegExp.prototype = OrigRegExp.prototype;
}

// 3. Monkey-patch child_process to prevent ENOENT crashes on Android
//    (xdg-open, open, etc. don't exist)
const child_process = require('node:child_process');
const { EventEmitter } = require('node:events');
const origSpawn = child_process.spawn;
const origExec = child_process.exec;
const origExecFile = child_process.execFile;

function makeDummy() {
    const d = new EventEmitter();
    d.stdin = { end() {}, on() {} };
    d.stdout = { on() {}, pipe() {} };
    d.stderr = { on() {} };
    setImmediate(() => d.emit('close', 1));
    return d;
}

function safeSpawn(cmd, args, options) {
    try {
        const child = origSpawn(cmd, args, options);
        child.on('error', (e) => {
            // Only swallow ENOENT — let other errors propagate
            if (e.code !== 'ENOENT') {
                console.error('Child process error:', cmd, e.message);
                // Re-emit so callers can handle it
                child.emit('child-error', e);
            }
        });
        return child;
    } catch (e) {
        if (e.code === 'ENOENT') {
            console.warn('Non-fatal spawn error (ignored):', e.message);
            return makeDummy();
        }
        throw e;
    }
}
child_process.spawn = safeSpawn;
child_process.exec = function(cmd, ...rest) {
    if (typeof cmd === 'string' && cmd.includes('xdg-open')) {
        console.warn('Skipping exec (xdg-open):', cmd.split(' ')[0]);
        const cb = rest[rest.length - 1];
        if (typeof cb === 'function') setImmediate(() => cb(new Error('Not supported on Android'), '', ''));
        return makeDummy();
    }
    return origExec.call(this, cmd, ...rest);
};
child_process.execFile = function(file, ...rest) {
    if (typeof file === 'string' && (file.includes('xdg-open') || file === 'open')) {
        console.warn('Skipping execFile:', file);
        const cb = rest[rest.length - 1];
        if (typeof cb === 'function') setImmediate(() => cb(new Error('Not supported on Android'), '', ''));
        return makeDummy();
    }
    return origExecFile.call(this, file, ...rest);
};

// Also global safety net for uncaught exceptions
process.on('uncaughtException', (err) => {
    if (err && err.code === 'ENOENT') {
        console.warn('Non-fatal error (ignored):', err.message);
        return;
    }
    console.error('Uncaught exception:', err);
});

// Keep the server alive when a Promise rejects without a .catch handler.
// In Node v24 the default behaviour is to tear the process down; a single
// failing request should never take the whole server with it. (Luker backport)
process.on('unhandledRejection', (reason) => {
    console.error('Unhandled promise rejection:', reason);
});

// Force localhost-only binding
// Override config.yaml listen:true → listen:false before ST reads it.
// Binding to 0.0.0.0 triggers Vulkan driver crash on OPPO/Realme.
// Android LAN access is handled by Java LanProxy on port 7999.
(function() {
    var fs = require('fs');
    var configPath = './config.yaml';
    try {
        var config = fs.readFileSync(configPath, 'utf8');
        var changed = false;
        if (/^\s*listen\s*:\s*true/m.test(config)) {
            config = config.replace(/^(\s*listen\s*:\s*)true/m, '$1false');
            changed = true;
        }
        // Keep CSRF enabled. The core reads this key as cliArgs.disableCsrf
        // (src/command-line.js) and only then registers csrfSync; disabling it
        // forces /csrf-token to answer 'disabled' and turns every write request
        // into an unauthenticated one. LanProxy forwards bytes verbatim, so its
        // session cookie and X-CSRF-Token header survive the hop unchanged.
        if (/^\s*disableCsrfProtection\s*:\s*true/m.test(config)) {
            config = config.replace(/^(\s*disableCsrfProtection\s*:\s*)true/m, '$1false');
            changed = true;
        } else if (!/^\s*disableCsrfProtection\s*:/m.test(config)) {
            config += '\ndisableCsrfProtection: false\n';
            changed = true;
        }
        // Android has no browser to open, so this only buys a failed xdg-open spawn
        // and an EACCES line on every start. The key is nested, so rewrite the one
        // inside browserLaunch and leave the other blocks' `enabled` keys alone.
        var eol = config.indexOf('\r\n') >= 0 ? '\r\n' : '\n';
        var lines = config.split(/\r?\n/);
        var launchAt = -1;
        for (var i = 0; i < lines.length && launchAt < 0; i++) {
            if (/^[ \t]*browserLaunch[ \t]*:[ \t]*$/.test(lines[i])) launchAt = i;
        }
        if (launchAt < 0) {
            config += (config.slice(-1) === '\n' ? '' : eol) + 'browserLaunch:' + eol + '  enabled: false' + eol;
            changed = true;
        } else {
            var childIndent = (lines[launchAt].match(/^[ \t]*/) || [''])[0] + '  ';
            var enabledAt = -1;
            for (var j = launchAt + 1; j < lines.length; j++) {
                if (lines[j].trim() === '') continue;
                if (lines[j].indexOf(childIndent) !== 0) break;
                if (/^[ \t]*enabled[ \t]*:/.test(lines[j])) enabledAt = j;
            }
            if (enabledAt < 0) {
                lines.splice(launchAt + 1, 0, childIndent + 'enabled: false');
                config = lines.join(eol);
                changed = true;
            } else if (!/^[ \t]*enabled[ \t]*:[ \t]*false[ \t]*$/.test(lines[enabledAt])) {
                lines[enabledAt] = childIndent + 'enabled: false';
                config = lines.join(eol);
                changed = true;
            }
        }
        if (changed) {
            fs.writeFileSync(configPath, config, 'utf8');
            console.log('[wrapper] config.yaml updated (listen→127.0.0.1, disableCsrfProtection→false, browserLaunch→false)');
        }
    } catch(e) {}
})();

// Sweep what an interrupted extension update left behind
// (src/endpoints/extensions.js). Updates clone into .stctrl-staging and swap the
// live folder through it, so a killed process can strand a folder there; builds
// before that staging directory existed left their temp folders inside the
// extension folders themselves, where the tavern reports each one as an extension
// without a manifest.json on every scan.
(function() {
    var fs = require('fs');
    var path = require('path');
    var cwd = process.cwd();
    var staging = path.join(cwd, '.stctrl-staging');
    var statePath = path.join(staging, 'state.json');
    var legacyName = /^\.stctrl-extension(-backup)?-\d+-[0-9a-f]+$/;

    // Restore before sweeping: a swap interrupted between its two renames leaves the
    // extension missing and its only copy inside staging.
    try {
        var state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        if (state && state.extensionPath && state.backupPath
            && !fs.existsSync(state.extensionPath) && fs.existsSync(state.backupPath)) {
            fs.renameSync(state.backupPath, state.extensionPath);
            console.log('[wrapper] restored extension folder after an interrupted update:', state.extensionPath);
        }
    } catch (_noState) {}

    try {
        fs.rmSync(staging, { recursive: true, force: true });
    } catch (_stagingErr) {}

    var roots = [
        path.join(cwd, 'public', 'scripts', 'extensions'),
        path.join(cwd, 'public', 'scripts', 'extensions', 'third-party'),
    ];
    try {
        fs.readdirSync(path.join(cwd, 'data')).forEach(function(entry) {
            var userExtensions = path.join(cwd, 'data', entry, 'extensions');
            try {
                if (fs.statSync(userExtensions).isDirectory()) roots.push(userExtensions);
            } catch (_notADirectory) {}
        });
    } catch (_noDataDir) {}

    var removed = 0;
    roots.forEach(function(root) {
        var names;
        try {
            names = fs.readdirSync(root);
        } catch (_missingRoot) {
            return;
        }
        names.forEach(function(name) {
            // Only the exact temp names this project wrote; an installed extension
            // never matches, so the sweep cannot reach user data.
            if (!legacyName.test(name)) return;
            try {
                fs.rmSync(path.join(root, name), { recursive: true, force: true });
                removed++;
            } catch (_removeErr) {}
        });
    });
    if (removed > 0) {
        console.log('[wrapper] removed', removed, 'leftover extension staging folder(s)');
    }
})();

// Keep the core's "CSRF protection is disabled" warning intact. It is the only
// signal that requests are running without CSRF validation, so silencing it
// would hide the exact condition this wrapper now expects never to happen.
// Older builds of this wrapper replaced that line inside the extracted core;
// when CSRF is active the core calls console.warn only in its disabled branch,
// so restoring the line costs nothing and cannot spam the log.
(function() {
    var fs = require('fs');
    var mainPath = './src/server-main.js';
    var warn = "console.warn('\\nCSRF protection is disabled. This will make your server vulnerable to CSRF attacks.\\n');";
    try {
        var src = fs.readFileSync(mainPath, 'utf8');
        var silenced = '// st-ctrl: csrf warning silenced';
        if (src.indexOf(silenced) >= 0) {
            src = src.replace(silenced, warn);
            fs.writeFileSync(mainPath, src, 'utf8');
            console.log('[wrapper] server-main.js CSRF warning restored');
        }
    } catch(e) {}
})();

// Compat-mode CSS transform
const http = require('node:http');

function parseCompatColor(value) {
    if (typeof value !== 'string') return null;
    var s = value.trim().toLowerCase();
    if (!s) return null;
    if (s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
    if (s === 'black') return { r: 0, g: 0, b: 0, a: 1 };
    if (s === 'white') return { r: 255, g: 255, b: 255, a: 1 };

    var hex = s.match(/^#([0-9a-f]{3,8})$/);
    if (hex) {
        var h = hex[1];
        if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2] + 'ff';
        else if (h.length === 6) h += 'ff';
        return {
            r: parseInt(h.slice(0, 2), 16),
            g: parseInt(h.slice(2, 4), 16),
            b: parseInt(h.slice(4, 6), 16),
            a: parseInt(h.slice(6, 8) || 'ff', 16) / 255,
        };
    }

    var rgb = s.match(/^rgba?\((.*)\)$/);
    if (!rgb) return null;
    var inner = rgb[1].trim();
    var alpha = 1;
    var slash = inner.split('/');
    if (slash.length > 1) {
        inner = slash[0].trim();
        var alphaText = slash[1].trim();
        alpha = alphaText.endsWith('%') ? parseFloat(alphaText) / 100 : parseFloat(alphaText);
    }
    var nums = inner.split(/[\s,]+/).filter(Boolean);
    if (nums.length > 3) alpha = parseFloat(nums[3]);
    if (nums.length < 3) return null;
    var r = parseFloat(nums[0]);
    var g = parseFloat(nums[1]);
    var b = parseFloat(nums[2]);
    if ([r, g, b, alpha].some(function(n) { return isNaN(n); })) return null;
    return {
        r: Math.max(0, Math.min(255, r)),
        g: Math.max(0, Math.min(255, g)),
        b: Math.max(0, Math.min(255, b)),
        a: Math.max(0, Math.min(1, alpha)),
    };
}

function splitCompatTopLevel(value) {
    var parts = [], depth = 0, start = 0;
    for (var i = 0; i < value.length; i++) {
        if (value[i] === '(') depth++;
        else if (value[i] === ')') depth--;
        else if (value[i] === ',' && depth === 0) {
            parts.push(value.slice(start, i).trim());
            start = i + 1;
        }
    }
    parts.push(value.slice(start).trim());
    return parts;
}

// Splits `var(--name)` / `var(--name, fallback)` into its two halves. Shared by the colour
// resolver and the weight resolver, because a theme writes both in the same shape.
function splitCompatVar(value) {
    var open = value.indexOf('(');
    var close = value.lastIndexOf(')');
    if (open < 0 || close < open) return null;
    var inner = value.slice(open + 1, close);
    var comma = -1, depth = 0;
    for (var i = 0; i < inner.length; i++) {
        if (inner[i] === '(') depth++;
        else if (inner[i] === ')') depth--;
        else if (inner[i] === ',' && depth === 0) { comma = i; break; }
    }
    return {
        name: (comma >= 0 ? inner.slice(0, comma) : inner).trim(),
        fallback: comma >= 0 ? inner.slice(comma + 1).trim() : null,
    };
}

// Variables reach this module as a map, but a caller that has already resolved scopes passes a
// lookup function instead. Accepting both keeps a shape mismatch from silently turning every
// weight into "unreadable", which would drop declarations rather than fail loudly.
function compatVarValue(variables, name) {
    if (typeof variables === 'function') return variables(name);
    if (variables == null) return undefined;
    return variables[name];
}

// A color-mix weight is a percentage, possibly written through a variable:
// `color-mix(in srgb, var(--yy) var(--opacity), transparent)` means the opacity variable.
// The var() fallback is deliberately not used: it is only the value when nothing ever defines
// the variable, and themes do define these at runtime. Baking the fallback in froze a white
// card fill where the live variable was the dark one the engine actually paints.
function compatWeightPercent(value, variables, depth) {
    var text = String(value == null ? '' : value).trim();
    if (text === '') return null;
    var literal = text.match(/^(-?\d*\.?\d+)\s*%$/);
    if (literal) return parseFloat(literal[1]);
    if (!/^var\(/i.test(text) || depth > 12) return null;
    var parts = splitCompatVar(text);
    if (!parts) return null;
    var resolved = compatVarValue(variables, parts.name);
    if (resolved !== undefined && resolved !== null && resolved !== '') {
        return compatWeightPercent(resolved, variables, depth + 1);
    }
    return null;
}

// Splits one side of a mix into its colour and its weight. `weightUnreadable` is the third
// state on purpose: an omitted weight defaults to an even split, an unreadable one must not,
// because guessing 50/50 there paints a colour the engine this fallback stands in for would
// not paint at all.
function parseCompatWeight(value, variables) {
    var s = value.trim();
    var match = s.match(/^(.+?)\s+(-?\d*\.?\d+)\s*%$/);
    if (match) return { c: match[1].trim(), p: parseFloat(match[2]) };
    var trailing = s.match(/^(.+?)\s+(var\([\s\S]+\))$/i);
    if (trailing) {
        var percent = compatWeightPercent(trailing[2], variables || {}, 0);
        return percent === null
            ? { c: trailing[1].trim(), p: -1, weightUnreadable: true }
            : { c: trailing[1].trim(), p: percent };
    }
    return { c: s, p: -1 };
}

function resolveCompatColor(value, variables, depth) {
    if (depth > 12 || typeof value !== 'string') return null;
    var s = value.trim();
    var parsed = parseCompatColor(s);
    if (parsed) return parsed;
    if (/^color-mix\(/i.test(s)) {
        var mixOpen = s.indexOf('(');
        var mixClose = s.lastIndexOf(')');
        if (mixOpen < 0 || mixClose <= mixOpen) return null;
        var mixParts = splitCompatTopLevel(s.slice(mixOpen + 1, mixClose));
        if (mixParts.length < 3) return null;
        var mixA = parseCompatWeight(mixParts[1], variables);
        var mixB = parseCompatWeight(mixParts[2], variables);
        if (mixA.weightUnreadable || mixB.weightUnreadable) return null;
        if (mixA.p < 0 && mixB.p < 0) { mixA.p = 50; mixB.p = 50; }
        else if (mixA.p < 0) mixA.p = Math.max(0, 100 - mixB.p);
        else if (mixB.p < 0) mixB.p = Math.max(0, 100 - mixA.p);
        return mixCompatColors(
            resolveCompatColor(mixA.c, variables, depth + 1),
            resolveCompatColor(mixB.c, variables, depth + 1),
            mixA.p,
            mixB.p
        );
    }
    if (!/^var\(/i.test(s)) return null;

    var ref = splitCompatVar(s);
    if (!ref) return null;
    var resolved = compatVarValue(variables, ref.name);
    if (resolved !== undefined && resolved !== null && resolved !== '') {
        return resolveCompatColor(resolved, variables, depth + 1);
    }
    // Same rule as compatWeightPercent: an unresolved variable leaves the operand unresolved
    // rather than taking its fallback, because the live value may be defined later.
    return null;
}

function mixCompatColors(c1, c2, p1, p2) {
    // An operand that could not be resolved leaves the mix unresolved; the caller keeps the
    // original declaration instead of writing half a colour.
    if (!c1 || !c2) return null;
    var total = p1 + p2;
    if (total <= 0) return c1;
    if (total > 100) {
        p1 = p1 * 100 / total;
        p2 = p2 * 100 / total;
    }
    var a1 = c1.a * p1;
    var a2 = c2.a * p2;
    var alpha = (a1 + a2) / 100;
    if (alpha <= 0) return { r: 0, g: 0, b: 0, a: 0 };
    return {
        r: Math.round((c1.r * a1 + c2.r * a2) / (a1 + a2)),
        g: Math.round((c1.g * a1 + c2.g * a2) / (a1 + a2)),
        b: Math.round((c1.b * a1 + c2.b * a2) / (a1 + a2)),
        a: Math.min(1, alpha),
    };
}

function compatColorString(c) {
    var alpha = Number(c.a.toFixed(4));
    // A zero alpha has no digits to keep, and the trimming below would leave `rgba(0,0,0,)`
    // in the stylesheet: an invalid declaration the engine drops is not the same as the
    // transparent colour the mix actually computed.
    if (alpha <= 0) return 'transparent';
    if (alpha >= 1) return 'rgb(' + c.r + ',' + c.g + ',' + c.b + ')';
    return 'rgba(' + c.r + ',' + c.g + ',' + c.b + ',' + String(alpha).replace(/0+$/, '').replace(/\.$/, '') + ')';
}

function parseCompatAlpha(value) {
    if (value == null) return 1;
    var text = String(value).trim().replace(/^\//, '');
    if (!text) return 1;
    var parsed = parseFloat(text);
    if (isNaN(parsed)) return 1;
    return text.endsWith('%') ? parsed / 100 : parsed;
}

function parseCompatOklchAlpha(args) {
    var match = String(args || '').match(/\/\s*([\d.]+%?)\s*$/);
    return match ? parseCompatAlpha(match[1]) : 1;
}

function protectSupportsConditions(css) {
    var conditions = [], out = '', i = 0;
    while (i < css.length) {
        var idx = css.indexOf('@supports', i);
        if (idx < 0) { out += css.slice(i); break; }
        out += css.slice(i, idx);
        var pos = idx + '@supports'.length, depth = 0, open = -1;
        for (; pos < css.length; pos++) {
            var ch = css[pos];
            if (ch === '(') depth++;
            else if (ch === ')') depth--;
            else if (ch === '{' && depth === 0) { open = pos; break; }
        }
        if (open < 0) { out += css.slice(idx); break; }
        var key = '__STCTRL_SUPPORTS_' + conditions.length + '__';
        conditions.push(css.slice(idx, open));
        out += key;
        i = open;
    }
    return { css: out, conditions: conditions };
}

function restoreSupportsConditions(css, conditions) {
    for (var i = 0; i < conditions.length; i++) {
        css = css.split('__STCTRL_SUPPORTS_' + i + '__').join(conditions[i]);
    }
    return css;
}

function convertContainerQueries(css) {
    return css.replace(
        /@container(?:\s+[-\w]+)?\s*\(\s*((?:inline-size|width|min-width|max-width|min-inline-size|max-inline-size)\s*(?::|[<>]=?)\s*[^)]*)\)/gi,
        '@media ($1)'
    );
}

function rewriteHasSelectors(css) {
    var rules = {}, out = '', i = 0;
    function stripHas(selector) {
        var result = '', p = 0;
        while (p < selector.length) {
            var hasIdx = selector.indexOf(':has(', p);
            if (hasIdx < 0) { result += selector.slice(p); break; }
            result += selector.slice(p, hasIdx);
            var open = hasIdx + 4, depth = 1, pos = open + 1;
            while (pos < selector.length && depth > 0) {
                if (selector[pos] === '(') depth++;
                else if (selector[pos] === ')') depth--;
                pos++;
            }
            p = pos;
        }
        return result.replace(/\s+/g, ' ').trim();
    }
    function classFor(inner, bases) {
        var key = inner + '\u0000' + bases.join(',');
        var hash = 5381;
        for (var h = 0; h < key.length; h++) hash = ((hash << 5) + hash) ^ key.charCodeAt(h);
        var className = 'st-has-' + (hash >>> 0).toString(36);
        rules[className] = { key: key, inner: inner, bases: bases };
        return className;
    }
    while (i < css.length) {
        var idx = css.indexOf(':has(', i);
        if (idx < 0) { out += css.slice(i); break; }
        out += css.slice(i, idx);
        var open = idx + 4, depth = 1, pos = open + 1;
        while (pos < css.length && depth > 0) {
            if (css[pos] === '(') depth++;
            else if (css[pos] === ')') depth--;
            pos++;
        }
        if (depth !== 0) { out += css.slice(idx); break; }
        var inner = css.slice(open + 1, pos - 1).trim();
        var selectorStart = Math.max(css.lastIndexOf('}', idx), css.lastIndexOf(';', idx)) + 1;
        var selectorEnd = css.indexOf('{', pos);
        if (selectorEnd < 0) selectorEnd = css.length;
        var bases = css.slice(selectorStart, selectorEnd).trim().split(',').map(stripHas).filter(Boolean);
        out += '.' + classFor(inner, bases);
        i = pos;
    }
    return { css: out, rules: rules };
}

function fixLegacyValueSyntax(css) {
    var identities = {
        '--tw-backdrop-blur': 'blur(0px)',
        '--tw-backdrop-brightness': 'brightness(1)',
        '--tw-backdrop-contrast': 'contrast(1)',
        '--tw-backdrop-grayscale': 'grayscale(0)',
        '--tw-backdrop-hue-rotate': 'hue-rotate(0deg)',
        '--tw-backdrop-invert': 'invert(0)',
        '--tw-backdrop-opacity': 'opacity(1)',
        '--tw-backdrop-saturate': 'saturate(1)',
        '--tw-backdrop-sepia': 'sepia(0)',
        '--tw-blur': 'blur(0px)',
        '--tw-brightness': 'brightness(1)',
        '--tw-contrast': 'contrast(1)',
        '--tw-grayscale': 'grayscale(0)',
        '--tw-hue-rotate': 'hue-rotate(0deg)',
        '--tw-invert': 'invert(0)',
        '--tw-saturate': 'saturate(1)',
        '--tw-sepia': 'sepia(0)',
        '--tw-drop-shadow': 'drop-shadow(0 0 #0000)',
        '--tw-rotate-x': 'rotateX(0deg)',
        '--tw-rotate-y': 'rotateY(0deg)',
        '--tw-rotate-z': 'rotateZ(0deg)',
        '--tw-skew-x': 'skewX(0deg)',
        '--tw-skew-y': 'skewY(0deg)',
    };
    for (var name in identities) {
        css = css.split('var(' + name + ',)').join('var(' + name + ', ' + identities[name] + ')');
    }
    css = css.split('var(--tw-ring-inset,)').join('var(--tw-ring-inset)');
    css = css.replace(/calc\(\s*(-?)infinity\s*\*\s*1(px|%|rem|em|vh|vw)\s*\)/gi, function(_, sign, unit) {
        return (sign || '') + '9999' + unit;
    });
    css = css.replace(/(--tw-gradient-position\s*:\s*[^;{}]+?)\s+in\s+(?:oklab|oklch|lab|lch|xyz(?:-[a-z0-9-]+)?)/gi, '$1');
    return css.replace(/((?:linear|radial|conic)-gradient\([^)]*?)\s+in\s+(?:oklab|oklch|lab|lch|xyz(?:-[a-z0-9-]+)?)/gi, '$1');
}

function fixCompatCSS(css) {
    var protectedCss = protectSupportsConditions(css);
    css = protectedCss.css;
    css = convertContainerQueries(css);
    var hasResult = rewriteHasSelectors(css);
    css = hasResult.css;
    css = fixLegacyValueSyntax(css);
    // Strip @layer blocks without leaving orphan closing braces.
    var layerOut = '', li = 0;
    while (li < css.length) {
        var liIdx = css.indexOf('@layer', li);
        if (liIdx < 0) { layerOut += css.slice(li); break; }
        layerOut += css.slice(li, liIdx);
        var layerOpen = css.indexOf('{', liIdx);
        var layerSemi = css.indexOf(';', liIdx);
        if (layerOpen < 0 || (layerSemi >= 0 && layerSemi < layerOpen)) {
            li = layerSemi >= 0 ? layerSemi + 1 : css.length;
            continue;
        }
        if (layerOpen - liIdx > 100) { layerOut += css.slice(liIdx, layerOpen + 1); li = layerOpen + 1; continue; }
        var layerDepth = 1, layerPos = layerOpen + 1;
        while (layerPos < css.length && layerDepth > 0) {
            if (css[layerPos] === '{') layerDepth++;
            else if (css[layerPos] === '}') layerDepth--;
            layerPos++;
        }
        layerOut += css.slice(layerOpen + 1, layerPos - 1);
        li = layerPos;
    }
    css = layerOut;
    css = css.replace(/:root,:host/g, ':root');
    css = css.replace(/::backdrop\s*,\s*/g, '');
    css = css.replace(/,\s*::backdrop/g, '');
    // Strip :where() — unsupported on Chrome < 88
    css = css.replace(/:where\(([^)]*)\)/g, '$1');
    // oklch() → rgb() (Tailwind v4)
    css = css.replace(/oklch\(([^)]+)\)/g, function(_, args) {
        var parts = args.split(/\s+/).filter(Boolean);
        var L = parseFloat(parts[0]) / (parts[0].indexOf('%') >= 0 ? 100 : 1);
        var C = parseFloat(parts[1]) || 0;
        var H = parseFloat(parts[2]) || 0;
        var alpha = parseCompatOklchAlpha(args);
        if (isNaN(L) || isNaN(C)) return 'transparent';
        var hRad = (H || 0) * Math.PI / 180;
        var a = C * Math.cos(hRad), b = C * Math.sin(hRad);
        var l_ = L + 0.3963377774 * a + 0.2158037573 * b;
        var m_ = L - 0.1055613458 * a - 0.0638541728 * b;
        var s_ = L - 0.0894841775 * a - 1.2914855480 * b;
        var l3 = l_*l_*l_, m3 = m_*m_*m_, s3 = s_*s_*s_;
        var rL = 4.0767416621*l3 - 3.3077115913*m3 + 0.2309699292*s3;
        var gL = -1.2684380046*l3 + 2.6097574011*m3 - 0.3413193965*s3;
        var bL = -0.0041960863*l3 - 0.7034186147*m3 + 1.7076147010*s3;
        function gam(c) { return c <= 0.0031308 ? 12.92*c : 1.055*Math.pow(c,1/2.4)-0.055; }
        var rr = Math.round(Math.max(0,Math.min(1,gam(rL)))*255);
        var gg = Math.round(Math.max(0,Math.min(1,gam(gL)))*255);
        var bb = Math.round(Math.max(0,Math.min(1,gam(bL)))*255);
        if (isNaN(alpha) || alpha >= 1) return 'rgb('+rr+','+gg+','+bb+')';
        if (alpha <= 0) return 'transparent';
        return 'rgba('+rr+','+gg+','+bb+','+alpha.toFixed(3).replace(/0+$/,'').replace(/\.$/,'')+')';
    });
    // rgb(from var(--X) r g b / A) → var(--X)
    css = css.replace(/rgb\(from\s+(var\(--[\w-]+\))\s+r\s+g\s+b\s*\/?\s*[\d.]*\)/gi, '$1');
    // Container-query units (cqw/cqi/cqh/cqb/cqmin/cqmax) need Chromium 105+;
    // on Chromium 91 a `clamp(14px, 2.5cqw, 18px)` font-size is invalid and
    // drops to the inherited size (statusbar time+location render equal).
    // Swap to the closest 91-compatible viewport units.
    css = css.replace(/(-?\d*\.?\d+)cqw/gi, '$1vw');
    css = css.replace(/(-?\d*\.?\d+)cqi/gi, '$1vw');
    css = css.replace(/(-?\d*\.?\d+)cqmax/gi, '$1vmax');
    css = css.replace(/(-?\d*\.?\d+)cqmin/gi, '$1vmin');
    css = css.replace(/(-?\d*\.?\d+)cqh/gi, '$1vh');
    css = css.replace(/(-?\d*\.?\d+)cqb/gi, '$1vh');
    var variables = {};
    var rootRe = /(:root|html|body)\s*\{([^}]*)\}/gi, rootMatch;
    while ((rootMatch = rootRe.exec(css)) !== null) {
        var rootVarRe = /(--[\w-]+)\s*:\s*([^;{}]+)/g, rootVarMatch;
        while ((rootVarMatch = rootVarRe.exec(rootMatch[2])) !== null) {
            var rootValue = rootVarMatch[2].trim();
            if (rootValue.endsWith('!important')) rootValue = rootValue.slice(0, -10).trim();
            variables[rootVarMatch[1]] = rootValue;
        }
    }
    var varRe = /(--[\w-]+)\s*:\s*([^;{}]+)/g, varMatch;
    while ((varMatch = varRe.exec(css)) !== null) {
        if (variables[varMatch[1]]) continue;
        var value = varMatch[2].trim();
        if (value.endsWith('!important')) value = value.slice(0, -10).trim();
        variables[varMatch[1]] = value;
    }

    // Resolve concrete colours when possible, otherwise keep the old best-colour fallback.
    var result = '', i = 0;
    while (i < css.length) {
        var idx = css.indexOf('color-mix(', i);
        if (idx < 0) { result += css.slice(i); break; }
        result += css.slice(i, idx);
        var depth = 1, j = idx + 10;
        while (j < css.length && depth > 0) { if (css[j] === '(') depth++; else if (css[j] === ')') depth--; j++; }
        var body = css.slice(idx + 10, j - 1);
        var parts = [], d = 0, s = 0;
        for (var k = 0; k < body.length; k++) {
            if (body[k] === '(') d++; else if (body[k] === ')') d--;
            else if (body[k] === ',' && d === 0) { parts.push(body.slice(s, k).trim()); s = k + 1; }
        }
        parts.push(body.slice(s).trim());
        if (parts.length < 3) { result += 'transparent'; i = j; continue; }
        var a = parseCompatWeight(parts[1], variables);
        var b = parseCompatWeight(parts[2], variables);
        // A weight this build cannot read is not an omitted one: leaving the declaration
        // alone drops it on the old engine (no paint), where guessing an even split would
        // paint a colour the modern engine does not.
        if (a.weightUnreadable || b.weightUnreadable) { result += css.slice(idx, j); i = j; continue; }
        if (a.p < 0 && b.p < 0) { a.p = 50; b.p = 50; }
        else if (a.p < 0) a.p = Math.max(0, 100 - b.p);
        else if (b.p < 0) b.p = Math.max(0, 100 - a.p);
        var ca = resolveCompatColor(a.c, variables, 0);
        var cb = resolveCompatColor(b.c, variables, 0);
        if (ca && cb) {
            result += compatColorString(mixCompatColors(ca, cb, Math.max(0, a.p), Math.max(0, b.p)));
            i = j;
            continue;
        }
        if ((!ca && /^var\(/i.test(a.c)) || (!cb && /^var\(/i.test(b.c))) {
            result += css.slice(idx, j);
            i = j;
            continue;
        }
        var best = (b.p > a.p && !/^transparent$/i.test(b.c)) ? b.c : a.c;
        result += best || 'transparent';
        i = j;
    }
    var hasClassNames = Object.keys(hasResult.rules);
    if (hasClassNames.length > 0) {
        var hasVars = hasClassNames.map(function(className) {
            return '--' + className + ':' + JSON.stringify(hasResult.rules[className]);
        }).join(';');
        result += ':root{' + hasVars + ';}';
    }
    return restoreSupportsConditions(result, protectedCss.conditions);
}

// Buffer CSS writes, transform in end()
var _bufs = new WeakMap();
var _origWrite = http.ServerResponse.prototype.write;
var _origEnd = http.ServerResponse.prototype.end;

http.ServerResponse.prototype.write = function(chunk, enc, cb) {
    if (this._st_cssFix || this._st_htmlFix) {
        if (!_bufs.has(this)) _bufs.set(this, []);
        if (chunk) _bufs.get(this).push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc || 'utf-8'));
        if (cb) cb();
        return true;
    }
    return _origWrite.call(this, chunk, enc, cb);
};

http.ServerResponse.prototype.end = function(chunk, enc, cb) {
    if (this._st_cssFix) {
        if (!_bufs.has(this)) _bufs.set(this, []);
        if (chunk) _bufs.get(this).push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc || 'utf-8'));
        var all = Buffer.concat(_bufs.get(this));
        var fixed = fixCompatCSS(all.toString('utf-8'));
        var out = Buffer.from(fixed, 'utf-8');
        try { this.removeHeader('Transfer-Encoding'); } catch(_) {}
        try { this.setHeader('Content-Length', out.length); } catch(_) {}
        _bufs.delete(this);
        return _origEnd.call(this, out, enc, cb);
    }
    if (this._st_htmlFix) {
        if (!_bufs.has(this)) _bufs.set(this, []);
        if (chunk) _bufs.get(this).push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc || 'utf-8'));
        var all = Buffer.concat(_bufs.get(this));
        var html = all.toString('utf-8');
        // Inject polyfill before first script to fix instanceof CSSMediaRule etc.
        html = html.replace('<head>', '<head><script>window.CSSMediaRule=window.CSSStyleRule=window.CSSKeyframesRule=window.CSSSupportsRule=window.CSSImportRule=window.CSSContainerRule=function(){}</script>');
        // Inject online-status fix: intercept placeholder assignment on #send_textarea
        // ST's i18n library resets the placeholder; override the setter.
        html = html.replace('</body>', '<script>(function(){'
            + 'var _int=setInterval(function(){'
            + 'var ta=document.querySelector("#send_textarea");'
            + 'if(!ta)return;'
            + 'clearInterval(_int);'
            + 'var _ct=ta.getAttribute("connected_text")||"Type a message, or /? for help";'
            + 'ta.placeholder=_ct;'
            + '// Override placeholder setter so nothing can change it back'
            + 'Object.defineProperty(ta,"placeholder",{'
            + 'get:function(){return _ct;},'
            + 'set:function(v){_ct=v.indexOf("未连接")>=0||v.indexOf("Not connected")>=0?_ct:v;},'
            + 'configurable:true'
            + '});'
            + '},50);'
            + '})();</script></body>');
        var out = Buffer.from(html, 'utf-8');
        try { this.removeHeader('Transfer-Encoding'); } catch(_) {}
        try { this.setHeader('Content-Length', out.length); } catch(_) {}
        _bufs.delete(this);
        return _origEnd.call(this, out, enc, cb);
    }
    return _origEnd.call(this, chunk, enc, cb);
};

// Hook createServer to flag CSS/HTML requests from compat clients
var _origCS = http.createServer;
http.createServer = function(app, ...args) {
    function wrapped(req, res) {
        var cookie = req.headers.cookie || '';
        var compat = cookie.indexOf('st_compat=1') >= 0;
        var url = req.url || '';
        res._st_cssFix = compat && /\.css(?:\?|$)/i.test(url);
        res._st_htmlFix = compat && !/\.(css|js|png|jpg|gif|svg|woff|woff2|ico|json|xml|map)(?:\?|$)/i.test(url) && (req.headers.accept || '').includes('text/html');
        return app(req, res);
    }
    return _origCS.call(http, wrapped, ...args);
};

// HTTP Keep-Alive (Luker backport)
// Reuse TCP connections for localhost traffic, cutting WebView↔Node latency.
http.globalAgent.keepAlive = true;

// Read per-install tavern optimization flags before ST modules are imported.
// Only the flags the core actually reads belong here: character IO, long memory and the session
// sampling override are consumed by the patched core at startup.
try {
    var fsOpts = require('fs');
    var optsPath = './tavern-opts.json';
    if (fsOpts.existsSync(optsPath)) {
        var tavernOpts = JSON.parse(fsOpts.readFileSync(optsPath, 'utf8'));
        process.env.STCTRL_OPT_CHAR_IO = tavernOpts.charImport === false ? '0' : '1';
        process.env.STCTRL_OPT_LONG_MEMORY = tavernOpts.longMemory === false ? '0' : '1';
        // Two memory systems exist during the transition: the retrieval engine and the per-chat
        // summary produced offline. Only one of them may write into the prompt.
        process.env.STCTRL_CHAT_MEMORY = tavernOpts.chatMemory === true ? '1' : '0';
        // Ghosting rewrites prompt history, so it ships off and only the reader turns it on;
        // the reaction layer only carries a kill switch. It is turned off with the memory switch
        // itself: the protocol is a model instruction, and every turn that carries it pays for
        // the state tag in the reply even when the reader asked for a model-free memory.
        process.env.STCTRL_CHAT_MEMORY_GHOST = tavernOpts.chatMemoryGhost === true ? '1' : '0';
        // Whether memory maintenance may call a model at all. Off means the rule ledger and the
        // local retrieval index are the whole feature: no pass, and no per-turn protocol asking
        // the model for a state tag that would be billed with every reply.
        process.env.STCTRL_CHAT_MEMORY_AGENT = tavernOpts.chatMemoryAgent === true ? '1' : '0';
        process.env.STCTRL_CHAT_MEMORY_REACTION = (
            tavernOpts.chatMemory === false
            || tavernOpts.chatMemoryAgent !== true
            || tavernOpts.chatMemoryReaction === false
        ) ? '0' : '1';
        if (typeof tavernOpts.chatMemoryBudget === 'number' && tavernOpts.chatMemoryBudget > 0) {
            process.env.STCTRL_CHAT_MEMORY_BUDGET = String(Math.floor(tavernOpts.chatMemoryBudget));
        }
        // Stored as an object by the console and read back as JSON. Passing it through the
        // environment is what lets a restarted core keep an override the reader switched on.
        if (tavernOpts.samplingOverride && typeof tavernOpts.samplingOverride === 'object') {
            process.env.STCTRL_OPT_SAMPLING_OVERRIDE = JSON.stringify(tavernOpts.samplingOverride);
        }
    }
} catch (_optsErr) {}

// Restore optional recall enhancement settings from the app-private data directory.
try {
    var fsEnhancement = require('fs');
    var enhancementPath = './data/memory-enhancement.json';
    if (fsEnhancement.existsSync(enhancementPath)) {
        var enhancement = JSON.parse(
            fsEnhancement.readFileSync(enhancementPath, 'utf8'),
        );
        var rewrite = enhancement.rewrite || {};
        var rerank = enhancement.rerank || {};
        // The switch is stored under the name the current build writes. A file written by an
        // earlier build carries the old flag instead, and it means the same thing: which helper
        // the reader wants. Reading only one of the two is what made a saved service stop being
        // restored after a restart.
        function helperWanted(current, legacy) {
            if (typeof current === 'boolean') {
                return current;
            }
            return legacy === true;
        }
        if (
            helperWanted(enhancement.rewriteRetrieval, enhancement.rewriteEnabled)
            && typeof rewrite.endpoint === 'string'
            && rewrite.endpoint.trim()
            && typeof rewrite.model === 'string'
            && rewrite.model.trim()
        ) {
            process.env.STCTRL_MEMORY_REWRITE_ENABLED = '1';
            process.env.STCTRL_MEMORY_REWRITE_ENDPOINT = rewrite.endpoint;
            process.env.STCTRL_MEMORY_REWRITE_MODEL = rewrite.model;
            process.env.STCTRL_MEMORY_REWRITE_API_KEY = rewrite.apiKey || '';
        }
        if (
            helperWanted(enhancement.rerankRetrieval, enhancement.rerankEnabled)
            && typeof rerank.endpoint === 'string'
            && rerank.endpoint.trim()
            && typeof rerank.model === 'string'
            && rerank.model.trim()
        ) {
            process.env.STCTRL_MEMORY_RERANK_ENABLED = '1';
            process.env.STCTRL_MEMORY_RERANK_ENDPOINT = rerank.endpoint;
            process.env.STCTRL_MEMORY_RERANK_MODEL = rerank.model;
            process.env.STCTRL_MEMORY_RERANK_API_KEY = rerank.apiKey || '';
        }
    }
} catch (_enhancementErr) {}

// Load the app-owned runtime before any core module. This is the stable
// injection boundary for version-specific compatibility adapters.
try {
    var stctrlRuntime = require('./stctrl-runtime.cjs');
    stctrlRuntime.install({ root: __dirname });
    console.info(
        '[stctrl-runtime] loaded',
        stctrlRuntime.RUNTIME_VERSION,
    );
} catch (_runtimeErr) {
    console.warn(
        '[stctrl-runtime] unavailable:',
        _runtimeErr && _runtimeErr.message,
    );
}

// Now load the real server — patches must be in place first
import('./server-real.js');

// Mount the memory service in-process, in parallel with the core boot.
// Best-effort: a port failure is logged and must never block the core from starting, and the
// service shares this process' lifecycle.
// State goes beside the core directory, never inside it: a core update replaces that directory,
// and whatever is stored there goes with it.
import('./memory-service.cjs')
    .then(function (serviceModule) {
        return serviceModule.startService({
            root: __dirname,
            dataDir: require('node:path').join(__dirname, '..', 'agent'),
        });
    })
    .then(function (result) {
        console.info('[memory] mounted, port=' + (result && result.port));
    })
    .catch(function (err) {
        console.warn('[memory] mount failed:', err && err.message);
    });
