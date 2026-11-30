const DEFAULT_TIMEOUT_MS = 15_000;

export class ProviderRequestError extends Error {
    constructor(message, status = 502) {
        super(message);
        this.name = 'ProviderRequestError';
        this.status = status;
    }
}

function bearerProvider(label, secretKey, url, extract = payload => payload?.data) {
    return {
        label, secretKey, extract,
        buildRequest(apiKey) {
            return { url, headers: { Authorization: 'Bearer ' + apiKey } };
        },
    };
}

const PROVIDERS = Object.freeze({
    openai: bearerProvider('OpenAI', 'api_key_openai', 'https://api.openai.com/v1/models',
        payload => payload?.data?.filter(model => /^(?:gpt-|o[134](?:-|$)|chat-)/i.test(model?.id ?? '')
            && !/(?:image|audio|realtime|transcrib|tts|instruct|codex)/i.test(model.id))),
    deepseek: bearerProvider('DeepSeek', 'api_key_deepseek', 'https://api.deepseek.com/models'),
    moonshot: bearerProvider('Kimi', 'api_key_moonshot', 'https://api.moonshot.ai/v1/models'),
    xai: bearerProvider('Grok', 'api_key_xai', 'https://api.x.ai/v1/language-models', payload => payload?.models),
    makersuite: {
        label: 'Gemini',
        secretKey: 'api_key_makersuite',
        buildRequest(apiKey) {
            return { url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000', headers: { 'x-goog-api-key': apiKey } };
        },
        extract(payload) {
            return (payload?.models ?? [])
                .filter(model => model.supportedGenerationMethods?.includes('generateContent') && /^models\/(?:gemini|gemma)-/i.test(model.name)
                    && !/(?:embedding|(?:^|-)tts(?:-|$)|native-audio|(?:^|-)live(?:-|$))/i.test(model.name))
                .map(model => ({ ...model, id: model.name.slice('models/'.length) }));
        },
        nextPage: payload => payload?.nextPageToken,
    },
    vertexai: { label: 'Vertex AI', secretKey: 'api_key_vertexai' },
    claude: {
        label: 'Claude',
        secretKey: 'api_key_claude',
        buildRequest(apiKey) {
            return {
                url: 'https://api.anthropic.com/v1/models?limit=1000',
                headers: {
                    'anthropic-version': '2023-06-01',
                    'x-api-key': apiKey,
                },
            };
        },
        extract(payload) {
            return Array.isArray(payload?.data) ? payload.data : [];
        },
    },
    cohere: {
        label: 'Cohere',
        secretKey: 'api_key_cohere',
        buildRequest(apiKey) {
            return {
                url: 'https://api.cohere.ai/v1/models?page_size=1000&endpoint=chat',
                headers: { Authorization: `Bearer ${apiKey}` },
            };
        },
        extract(payload) {
            return (Array.isArray(payload?.models) ? payload.models : [])
                .filter(model => model?.is_deprecated !== true)
                .filter(model => !Array.isArray(model?.endpoints) || model.endpoints.includes('chat'))
                .map(model => ({ ...model, id: model.name }));
        },
    },
    zai: {
        label: 'Z.AI',
        secretKey: 'api_key_zai',
        variants: new Set(['common', 'coding']),
        buildRequest(apiKey, variant) {
            const baseUrl = variant === 'coding'
                ? 'https://api.z.ai/api/coding/paas/v4'
                : 'https://api.z.ai/api/paas/v4';
            return {
                url: `${baseUrl}/models`,
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    'Accept-Language': 'en-US,en',
                },
            };
        },
        extract(payload) {
            return Array.isArray(payload?.data) ? payload.data : [];
        },
    },
    minimax: {
        label: 'MiniMax',
        secretKey: 'api_key_minimax',
        variants: new Set(['global', 'cn']),
        buildRequest(apiKey, variant) {
            const baseUrl = variant === 'cn'
                ? 'https://api.minimaxi.com/v1'
                : 'https://api.minimax.io/v1';
            return {
                url: `${baseUrl}/models`,
                headers: { Authorization: `Bearer ${apiKey}` },
            };
        },
        extract(payload) {
            return Array.isArray(payload?.data) ? payload.data : [];
        },
    },
});

function cleanText(value, maximumLength = 512) {
    if (typeof value !== 'string') {
        return '';
    }

    return value.trim().slice(0, maximumLength);
}

export function getProvider(source) {
    return Object.hasOwn(PROVIDERS, source) ? PROVIDERS[source] : null;
}

export function validateVariant(provider, variant) {
    if (!provider.variants) {
        return '';
    }

    return provider.variants.has(variant) ? variant : [...provider.variants][0];
}

export function normalizeModels(records) {
    const models = new Map();

    for (const record of Array.isArray(records) ? records : []) {
        const id = cleanText(record?.id ?? record?.name);
        if (!id || models.has(id)) {
            continue;
        }

        const displayName = cleanText(record?.display_name ?? record?.displayName ?? record?.name ?? id);
        models.set(id, {
            id,
            displayName: displayName || id,
            inputTokenLimit: Number.isFinite(record.inputTokenLimit) ? record.inputTokenLimit : undefined,
            maxTemperature: Number.isFinite(record.maxTemperature) ? record.maxTemperature : undefined,
            context_length: Number.isFinite(record.context_length) ? record.context_length : undefined,
            supports_image_in: typeof record.supports_image_in === 'boolean' ? record.supports_image_in : undefined,
        });
    }

    return [...models.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function mapProviderStatus(status) {
    if (status === 401 || status === 403) {
        return 401;
    }

    if (status === 429) {
        return 429;
    }

    return 502;
}

export async function discoverModels({ source, variant = '', apiKey, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch }) {
    const provider = getProvider(source);
    if (!provider) {
        throw new ProviderRequestError('Unsupported provider.', 400);
    }

    if (!apiKey) {
        throw new ProviderRequestError(`No saved ${provider.label} API key was found.`, 400);
    }

    const safeVariant = validateVariant(provider, variant);
    const request = provider.buildRequest(apiKey, safeVariant);
    const url = new URL(request.url);
    const signal = AbortSignal.timeout(timeoutMs);
    const records = [];
    const pageTokens = new Set();
    for (;;) {
        let response;
        try {
            response = await fetchImpl(url.toString(), {
                method: 'GET',
                redirect: 'error',
                headers: { Accept: 'application/json', ...request.headers },
                signal,
            });
        } catch (error) {
            const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
            throw new ProviderRequestError(isTimeout ? 'The provider request timed out.' : 'The provider could not be reached.', isTimeout ? 504 : 502);
        }
        if (!response.ok) {
            throw new ProviderRequestError(
                'The ' + provider.label + ' models endpoint returned HTTP ' + response.status + '.',
                mapProviderStatus(response.status),
            );
        }

        let payload;
        try {
            payload = await response.json();
            const page = provider.extract(payload);
            if (!Array.isArray(page)) throw new Error('Missing model list');
            records.push(...page);
        } catch {
            throw new ProviderRequestError('The ' + provider.label + ' models endpoint returned an invalid model list.');
        }

        const token = provider.nextPage?.(payload);
        if (!token) break;
        if (typeof token !== 'string' || pageTokens.has(token) || pageTokens.size >= 20) {
            throw new ProviderRequestError('The ' + provider.label + ' models endpoint returned invalid pagination.');
        }
        pageTokens.add(token);
        url.searchParams.set('pageToken', token);
    }
    const models = normalizeModels(records);
    if (models.length === 0) {
        throw new ProviderRequestError(`The ${provider.label} models endpoint returned no usable chat models.`);
    }

    return {
        source,
        variant: safeVariant,
        models,
    };
}

export function vertexConfig(body = {}) {
    const authMode = body.vertexai_auth_mode || 'express';
    const region = body.vertexai_region || 'us-central1';
    const project = body.vertexai_express_project_id || '';
    if (!['express', 'full'].includes(authMode)
        || typeof region !== 'string' || !/^(global|[a-z]+(?:-[a-z]+)*[0-9])$/.test(region)
        || typeof project !== 'string' || !/^[a-zA-Z0-9:.-]{0,128}$/.test(project)) {
        throw new ProviderRequestError('Invalid Vertex AI authentication mode, region, or project.', 400);
    }
    return { vertexai_auth_mode: authMode, vertexai_region: region, vertexai_express_project_id: project };
}

// Model Garden publisher catalog, as used by Google Gen AI SDK query_base.
// projects/.../models is the user's Model Registry, not the Gemini catalog.
export async function discoverVertexModels({ config, auth, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch }) {
    config = vertexConfig(config);
    const host = config.vertexai_region === 'global' ? 'aiplatform.googleapis.com'
        : `${config.vertexai_region}-aiplatform.googleapis.com`;
    const url = new URL(`https://${host}/v1beta1/publishers/google/models`);
    url.searchParams.set('pageSize', '100');
    const headers = { Accept: 'application/json' };
    if (auth?.authType === 'express' && auth.authHeader?.startsWith('Bearer ')) {
        headers['x-goog-api-key'] = auth.authHeader.slice(7);
    } else if (auth?.authType === 'full' && auth.authHeader?.startsWith('Bearer ')) {
        headers.Authorization = auth.authHeader;
    } else {
        throw new ProviderRequestError('Vertex AI credentials are unavailable.', 400);
    }
    const signal = AbortSignal.timeout(timeoutMs);
    const records = [];
    const seenTokens = new Set();
    for (let page = 0; page < 50; page++) {
        let response;
        try {
            response = await fetchImpl(url.toString(), { headers, signal, redirect: 'error' });
        } catch (error) {
            const timedOut = signal.aborted || ['TimeoutError', 'AbortError'].includes(error?.name);
            throw new ProviderRequestError(timedOut ? 'Vertex AI model discovery timed out.' : 'Vertex AI could not be reached.', timedOut ? 504 : 502);
        }
        if (!response.ok) {
            throw new ProviderRequestError(`Vertex AI model catalog returned HTTP ${response.status}. Check the saved credentials and Model Garden access; the original model list is retained.`, mapProviderStatus(response.status));
        }
        let payload;
        try { payload = await response.json(); } catch {
            throw new ProviderRequestError('Vertex AI returned invalid JSON.');
        }
        if (!Array.isArray(payload?.publisherModels)) {
            throw new ProviderRequestError('Vertex AI did not return a publisher model catalog.');
        }
        for (const model of payload.publisherModels) {
            const id = typeof model?.name === 'string' ? model.name.replace(/^publishers\/google\/models\//, '') : '';
            // Live/audio-only and embedding models cannot use ST's generateContent chat route.
            if (!/^gemini-[a-zA-Z0-9._-]+$/.test(id) || /embedding|(?:^|-)live(?:-|$)|native-audio|tts/i.test(id)) continue;
            records.push({ id, displayName: model.displayName || id });
        }
        const token = payload.nextPageToken;
        if (!token) {
            const models = normalizeModels(records);
            if (!models.length) throw new ProviderRequestError('Vertex AI returned no compatible Gemini chat models.');
            return { source: 'vertexai', variant: '', models, catalog: true };
        }
        if (typeof token !== 'string' || seenTokens.has(token)) break;
        seenTokens.add(token);
        url.searchParams.set('pageToken', token);
    }
    throw new ProviderRequestError('Vertex AI model catalog pagination did not finish.');
}
