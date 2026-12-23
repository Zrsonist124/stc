'use strict';
// Reads the model connection the user already configured in the tavern.
//
// Two callers need it — the memory pass and the agent runtime — and a second copy drifts:
// a user who pasted an address without "https://" could still chat in the tavern while the
// memory pass failed with "Failed to parse URL from api.<host>/chat/completions", because
// the tavern repairs such input and the copy did not.
//
// The tavern also speaks more than one protocol. Most sources use OpenAI's
// chat-completions shape, but Claude uses the Messages API and Google uses
// generateContent; sending either an OpenAI body returns 404. So the table below records
// which of the three shapes each source speaks, and the caller builds accordingly.

const fs = require('node:fs');
const path = require('node:path');

/**
 * Base URL and wire protocol per tavern source id.
 *
 * Ids are the ones SillyTavern stores in `oai_settings.chat_completion_source`
 * (`claude`, not `anthropic`; `makersuite` for a Gemini API key; `zai` for Z.ai). A
 * source missing from this table still works when the user stored its endpoint by hand:
 * the stored value wins, and only the protocol has to be guessed (OpenAI's).
 *
 * `endpointOnly` marks sources the tavern assembles from several fields — a project id,
 * a deployment name, an account id. A single URL cannot express those, so they are
 * reported as unusable up front instead of failing later with an opaque 404.
 */
const SOURCES = {
    openai: { base: 'https://api.openai.com/v1', protocol: 'openai' },
    openrouter: { base: 'https://openrouter.ai/api/v1', protocol: 'openai' },
    claude: { base: 'https://api.anthropic.com/v1', protocol: 'anthropic' },
    mistralai: { base: 'https://api.mistral.ai/v1', protocol: 'openai' },
    groq: { base: 'https://api.groq.com/openai/v1', protocol: 'openai' },
    deepseek: { base: 'https://api.deepseek.com/v1', protocol: 'openai' },
    perplexity: { base: 'https://api.perplexity.ai', protocol: 'openai' },
    xai: { base: 'https://api.x.ai/v1', protocol: 'openai' },
    siliconflow: { base: 'https://api.siliconflow.cn/v1', protocol: 'openai' },
    moonshot: { base: 'https://api.moonshot.ai/v1', protocol: 'openai' },
    fireworks: { base: 'https://api.fireworks.ai/inference/v1', protocol: 'openai' },
    cometapi: { base: 'https://api.cometapi.com/v1', protocol: 'openai' },
    aimlapi: { base: 'https://api.aimlapi.com/v1', protocol: 'openai' },
    electronhub: { base: 'https://api.electronhub.ai/v1', protocol: 'openai' },
    chutes: { base: 'https://llm.chutes.ai/v1', protocol: 'openai' },
    nanogpt: { base: 'https://nano-gpt.com/api/v1', protocol: 'openai' },
    pollinations: { base: 'https://gen.pollinations.ai/v1', protocol: 'openai' },
    zai: { base: 'https://api.z.ai/api/paas/v4', protocol: 'openai' },
    minimax: { base: 'https://api.minimax.io/v1', protocol: 'openai' },
    ai21: { base: 'https://api.ai21.com/studio/v1', protocol: 'openai' },
    // Local runtimes take no key by design, and the tavern sends their requests without an
    // Authorization header. Marked on the entry rather than in a second table, so a source's
    // nature is written once.
    ollama: { base: 'http://127.0.0.1:11434/v1', protocol: 'openai', keyless: true },
    koboldcpp: { base: 'http://127.0.0.1:5001/v1', protocol: 'openai', keyless: true },
    lmstudio: { base: 'http://127.0.0.1:1234/v1', protocol: 'openai', keyless: true },
    makersuite: { base: 'https://generativelanguage.googleapis.com/v1beta', protocol: 'gemini' },
    vertexai: {
        base: '',
        protocol: 'gemini',
        endpointOnly: 'Google Vertex AI 还要项目与地区，这一处填不下；请改用「自定义」并填 OpenAI 兼容地址',
    },
    azure_openai: {
        base: '',
        protocol: 'openai',
        endpointOnly: 'Azure 还要部署名与接口版本，这一处填不下；请改用「自定义」并填完整地址',
    },
    workers_ai: {
        base: '',
        protocol: 'openai',
        endpointOnly: 'Cloudflare Workers AI 还要账号信息，这一处填不下；请改用「自定义」并填完整地址',
    },
    cohere: {
        base: '',
        protocol: 'openai',
        endpointOnly: 'Cohere 的对话接口不是这个形状；请改用「自定义」并填 OpenAI 兼容地址',
    },
};

/** Base URLs only, for callers that predate the protocol table. */
const ENDPOINTS = Object.keys(SOURCES).reduce(function (acc, id) {
    if (SOURCES[id].base) acc[id] = SOURCES[id].base;
    return acc;
}, {});

function readSecret(value) {
    if (typeof value === 'string') return value || null;
    if (Array.isArray(value)) {
        const active = value.find(function (entry) { return entry && entry.active && entry.value; })
            || value.find(function (entry) { return entry && entry.value; });
        return active ? active.value : null;
    }
    if (value && typeof value === 'object' && typeof value.value === 'string') return value.value || null;
    return null;
}

/**
 * A usable base URL, or '' when the input cannot be repaired.
 *
 * Users paste addresses in every shape the tavern accepts: with and without a scheme,
 * with the /chat/completions path still attached, with a trailing slash, sometimes only
 * the host. The tavern normalises these, so a stored value that looks broken may still
 * be a working configuration — this is where that repair happens for this app's calls.
 */
function normalizeEndpoint(value) {
    let url = String(value == null ? '' : value).trim();
    if (!url) return '';
    url = url.replace(/^["'`]+|["'`]+$/g, '').trim();
    // Drop the path a user may have copied whole from a sample curl.
    url = url.replace(/\/+$/, '').replace(/\/chat\/completions$/i, '').replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(url)) {
        const looksLikeHost = /\.[a-z]{2,}(\/|:|$)/i.test(url) || /^localhost(:\d+)?(\/|$)/i.test(url);
        // "cn" or "v1" on their own is a truncated paste, not a host; guessing a scheme
        // for it would build a URL that fails later with a message nobody can act on.
        if (!looksLikeHost) return '';
        url = 'https://' + url;
    }
    let parsed;
    try {
        parsed = new URL(url);
    } catch (e) {
        return '';
    }
    if (!parsed.hostname || (!parsed.hostname.includes('.') && parsed.hostname !== 'localhost')) return '';
    // OpenAI-compatible APIs expect the version segment; users leave it out often enough
    // that adding it is safer than sending every request to the bare origin.
    if (!parsed.pathname || parsed.pathname === '/') parsed.pathname = '/v1';
    const trimmedPath = parsed.pathname.replace(/\/+$/, '');
    return parsed.origin + trimmedPath + (parsed.search || '');
}

function knownSource(source) {
    return SOURCES[String(source || '').toLowerCase()] || null;
}

/**
 * Provider, model, endpoint and key as the tavern has them.
 *
 * Returns null when the tavern has no settings at all (nothing configured yet), and
 * otherwise an object carrying `problem` — 'url', 'model' or 'key' — so the caller can
 * say which piece is missing instead of failing on a fetch with an unreadable message.
 */
function resolveTavernModel(coreDir) {
    const settingsPath = path.join(coreDir, 'data', 'default-user', 'settings.json');
    const secretsPath = path.join(coreDir, 'data', 'default-user', 'secrets.json');
    if (!fs.existsSync(settingsPath)) return null;
    let settings;
    try {
        settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    } catch (e) {
        return null;
    }
    let secrets = {};
    try {
        secrets = JSON.parse(fs.readFileSync(secretsPath, 'utf8')) || {};
    } catch (e) {
        secrets = {};
    }
    const oai = settings.oai_settings || {};
    const source = oai.chat_completion_source
        || settings.chat_completion_source
        || settings.main_api
        || 'openai';
    const known = knownSource(source);
    const model = oai[source + '_model']
        || (known && known.protocol === 'gemini' ? oai.google_model : '')
        || settings.new_chat_model
        || oai.openai_model
        || settings.model
        || '';
    const apiKey = readSecret(secrets['api_key_' + source])
        || readSecret(secrets.api_key)
        || (typeof oai[source + '_api_key'] === 'string' ? oai[source + '_api_key'] : null)
        || null;
    const stored = oai[source + '_endpoint'] || oai.custom_url || settings.custom_chat_endpoint;
    // The stored endpoint wins: it is what the tavern itself would call, including a
    // reverse proxy or a mirror the user typed in.
    const baseUrl = normalizeEndpoint(stored) || normalizeEndpoint(known && known.base);
    const protocol = (known && known.protocol) || 'openai';
    let problem = null;
    let detail = '';
    if (known && known.endpointOnly && !normalizeEndpoint(stored)) {
        problem = 'url';
        detail = known.endpointOnly;
    } else if (!baseUrl) problem = 'url';
    else if (!model) problem = 'model';
    // A missing key only stops a source known to need one. An unknown id means the endpoint was
    // stored by hand, and a hand-entered one may be a local gateway or a keyless proxy the chat
    // page already works against. Cloud sources keep the up-front check because there a missing
    // key fails later with a 401 nobody can act on.
    else if (!apiKey && known && !known.keyless) problem = 'key';
    return {
        source: source,
        model: model,
        baseUrl: baseUrl,
        apiKey: apiKey,
        protocol: protocol,
        problem: problem,
        detail: detail,
        // Kept for callers that predate `problem` and only check for a usable pair.
        ok: !problem,
    };
}

/** One sentence for the reader when the connection cannot be used. */
function describeProblem(resolved) {
    if (!resolved) return '记忆服务读不到核心的模型配置';
    // A caller that knows why — the memory page's own connection, a source this table cannot
    // express — has already written the sentence; repeating it in generic words sends the reader
    // to the wrong settings page.
    if (typeof resolved.detail === 'string' && resolved.detail) return resolved.detail;
    if (resolved.problem === 'url') {
        return '连接地址不完整：到核心的 API 设置里确认地址写成完整网址，例如 https://api.siliconflow.cn/v1';
    }
    if (resolved.problem === 'model') return '没有选模型：到核心的 API 设置里选一个模型';
    if (resolved.problem === 'key') return '没有可用的密钥：到核心的 API 设置里填好并保存';
    return '';
}

module.exports = {
    SOURCES: SOURCES,
    ENDPOINTS: ENDPOINTS,
    normalizeEndpoint: normalizeEndpoint,
    resolveTavernModel: resolveTavernModel,
    describeProblem: describeProblem,
};
