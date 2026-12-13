'use strict';

const fs = require('node:fs');
const path = require('node:path');

const RUNTIME_VERSION = 1;
const FEATURE_MIN_CORE = Object.freeze({
    compatibility: '1.18.0',
    longChat: '1.19.0',
    characterImport: '1.19.0',
    memory: '1.19.0',
});

function parseVersion(value) {
    return String(value ?? '')
        .trim()
        .replace(/^v/i, '')
        .split(/[.+-]/)
        .slice(0, 3)
        .map((part) => {
            const parsed = Number.parseInt(part, 10);
            return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
        });
}

function compareVersion(left, right) {
    const a = parseVersion(left);
    const b = parseVersion(right);
    for (let index = 0; index < 3; index += 1) {
        if ((a[index] ?? 0) !== (b[index] ?? 0)) {
            return (a[index] ?? 0) - (b[index] ?? 0);
        }
    }
    return 0;
}

function readCoreVersion(root) {
    try {
        const packageJson = JSON.parse(
            fs.readFileSync(path.join(root, 'package.json'), 'utf8'),
        );
        if (typeof packageJson.version === 'string' && packageJson.version.trim()) {
            return packageJson.version.trim();
        }
    } catch {
        // Fall through to the version marker written by the Android updater.
    }
    try {
        const marker = fs.readFileSync(
            path.join(root, 'core_version.txt'),
            'utf8',
        );
        return marker.trim();
    } catch {
        return '';
    }
}

function supportedFeatures(coreVersion) {
    return Object.fromEntries(
        Object.entries(FEATURE_MIN_CORE).map(([feature, minimum]) => [
            feature,
            Boolean(coreVersion)
                && compareVersion(coreVersion, minimum) >= 0,
        ]),
    );
}

function disableStartupExtensionUpdate(root) {
    const file = path.join(root, 'public', 'scripts', 'extensions.js');
    if (!fs.existsSync(file)) {
        return false;
    }
    const original = fs.readFileSync(file, 'utf8');
    const oldLf = '    if (versionChanged && enableAutoUpdate) {\n'
        + '        await autoUpdateExtensions(false);\n'
        + '    }\n\n'
        + '    await activateExtensions();';
    const newLf = '    // Extension updates are manual on Android so startup '
        + 'never waits on network I/O.\n'
        + '    await activateExtensions();';
    const oldCrlf = oldLf.replaceAll('\n', '\r\n');
    const newCrlf = newLf.replaceAll('\n', '\r\n');
    let updated = original;
    if (original.includes(oldLf)) {
        updated = original.replace(oldLf, newLf);
    } else if (original.includes(oldCrlf)) {
        updated = original.replace(oldCrlf, newCrlf);
    }
    if (updated !== original) {
        fs.writeFileSync(file, updated);
        return true;
    }
    return false;
}

/**
 * Records the last tavern entry that did not come from the app's own WebView, so the
 * console can say where the tavern was opened from. The app marks its WebView user
 * agent, and only page requests count: asset and API traffic would drown the signal.
 */
const APP_UA_MARKER = 'STCtrlApp';
const ACCESS_FILE = 'stctrl-access.json';
let accessRecorderInstalled = false;

function installAccessRecorder(root) {
    if (accessRecorderInstalled) {
        return;
    }
    accessRecorderInstalled = true;
    try {
        const http = require('http');
        const createServer = http.createServer;
        http.createServer = function patchedCreateServer(...args) {
            const server = createServer.apply(this, args);
            server.prependListener('request', (request) => {
                try {
                    const url = String(request.url || '');
                    if (url !== '/' && url.split('?')[0] !== '/index.html') {
                        return;
                    }
                    const agent = String(request.headers['user-agent'] || '');
                    if (agent.includes(APP_UA_MARKER)) {
                        return;
                    }
                    const dataDir = path.join(root, 'data');
                    fs.mkdirSync(dataDir, { recursive: true });
                    fs.writeFileSync(
                        path.join(dataDir, ACCESS_FILE),
                        JSON.stringify({
                            at: Date.now(),
                            ip: String(request.socket?.remoteAddress || ''),
                            userAgent: agent.slice(0, 200),
                            path: url.slice(0, 120),
                        }, null, 2),
                    );
                } catch {
                    // Reporting where the tavern was opened must never break a request.
                }
            });
            return server;
        };
    } catch {
        // Without http there is nothing to record; the console falls back to its own state.
    }
}

function install(options = {}) {
    const root = options.root ?? __dirname;
    const coreVersion = options.coreVersion ?? readCoreVersion(root);
    installAccessRecorder(root);
    const runtime = Object.freeze({
        runtimeVersion: RUNTIME_VERSION,
        coreVersion,
        capabilities: Object.freeze(supportedFeatures(coreVersion)),
    });
    globalThis.STCTRL_RUNTIME = runtime;
    try {
        const dataDir = path.join(root, 'data');
        fs.mkdirSync(dataDir, { recursive: true });
        fs.writeFileSync(
            path.join(dataDir, 'stctrl-runtime.json'),
            JSON.stringify(runtime, null, 2),
        );
    } catch {
        // Runtime capability reporting must not prevent the core from starting.
    }
    const extensionUpdatePatched = disableStartupExtensionUpdate(root);
    if (extensionUpdatePatched) {
        console.info('[stctrl-runtime] startup extension updates disabled');
    }
    return runtime;
}

module.exports = {
    APP_UA_MARKER,
    FEATURE_MIN_CORE,
    RUNTIME_VERSION,
    compareVersion,
    install,
    installAccessRecorder,
    readCoreVersion,
    supportedFeatures,
};
