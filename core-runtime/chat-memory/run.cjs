'use strict';
// Runs one memory pass over every chat that has new messages. This is the sub-agent the app
// dispatches: it reads the chat files, calls the model the reader already configured, and writes
// only the sidecar files under the data directory.

const path = require('node:path');
const scan = require('./scan.cjs');
const model = require('./model.cjs');
const engine = require('./engine.cjs');

function parseArgs(argv) {
    const args = {};
    for (let index = 0; index < argv.length; index += 1) {
        const key = argv[index];
        if (!key.startsWith('--')) continue;
        const name = key.slice(2);
        const next = argv[index + 1];
        if (next && !next.startsWith('--')) {
            args[name] = next;
            index += 1;
        } else {
            args[name] = true;
        }
    }
    return args;
}

/**
 * @param {{coreDir: string, dataDir: string, only?: string, maxChats?: number}} options
 */
async function run(options) {
    const coreDir = options.coreDir;
    const dataDir = options.dataDir;
    if (!coreDir || !dataDir) throw new Error('coreDir and dataDir are required');
    const resolved = options.model || model.resolveMemoryModel(coreDir);
    if (!resolved || resolved.problem) {
        throw new Error(require('./tavern-endpoint.cjs').describeProblem(resolved));
    }
    let chats = options.chats || scan.listChats(coreDir, options.userHandle);
    if (options.only) {
        chats = chats.filter(function (chat) {
            return chat.chatId === options.only || chat.characterId === options.only;
        });
    }
    // The engine orders by "furthest behind" when a limit is given, so the limit is passed on
    // rather than applied to the scan order here.
    return engine.runAll({
        coreDir: coreDir,
        dataDir: dataDir,
        chats: chats,
        maxChats: options.maxChats,
        complete: function (messages) {
            return model.completeWith(resolved, messages, { maxTokens: options.maxTokens });
        },
        now: options.now,
    });
}

module.exports = { run: run, parseArgs: parseArgs };

if (require.main === module) {
    const args = parseArgs(process.argv.slice(2));
    run({
        coreDir: args.core ? path.resolve(args.core) : process.cwd(),
        dataDir: args.data ? path.resolve(args.data) : path.resolve('chat-memory-data'),
        only: typeof args.only === 'string' ? args.only : undefined,
        maxChats: args['max-chats'] ? parseInt(args['max-chats'], 10) : undefined,
    }).then(function (report) {
        console.log('[chat-memory] scanned=' + report.scanned
            + ' processed=' + report.processed
            + ' skipped=' + report.skipped
            + ' failed=' + report.failed);
        report.results.forEach(function (row) {
            const r = row.result;
            const detail = r.skipped
                ? 'skipped (' + r.reason + ')'
                : r.ok
                    ? 'ok, ' + r.entries + ' entries, slice ' + r.slice.from + '-' + r.slice.to
                    : 'failed: ' + r.error;
            console.log('  ' + row.characterId + ' / ' + row.chatId + ': ' + detail);
        });
        process.exit(report.failed > 0 ? 1 : 0);
    }).catch(function (error) {
        console.error('[chat-memory] ' + (error && error.message ? error.message : error));
        process.exit(2);
    });
}
