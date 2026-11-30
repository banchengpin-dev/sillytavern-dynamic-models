import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

import { discoverModels, discoverVertexModels, vertexConfig, getProvider, ProviderRequestError, validateVariant } from './lib/providers.js';

export const info = {
    id: 'sillydroid-dynamic-models',
    name: 'Dynamic Model Discovery',
    description: 'Secure server-side model discovery for selected SillyTavern chat completion providers.',
};

const CACHE_TTL_MS = 5 * 60 * 1000;
const cache = new Map();
let secretModulePromise;
let googleModulePromise;
const pluginDirectory = path.dirname(fileURLToPath(import.meta.url));

async function loadSecretModule() {
    if (secretModulePromise) {
        return secretModulePromise;
    }

    const candidates = [
        path.resolve(process.cwd(), 'src/endpoints/secrets.js'),
        path.resolve(pluginDirectory, '..', '..', 'src/endpoints/secrets.js'),
    ];
    const secretModulePath = candidates.find(candidate => fs.existsSync(candidate));

    if (!secretModulePath) {
        throw new Error('Could not locate SillyTavern src/endpoints/secrets.js.');
    }

    secretModulePromise = import(pathToFileURL(secretModulePath).href);
    return secretModulePromise;
}

async function loadGoogleModule() {
    if (!googleModulePromise) {
        const candidates = [path.resolve(process.cwd(), 'src/endpoints/google.js'),
            path.resolve(pluginDirectory, '..', '..', 'src/endpoints/google.js')];
        const filename = candidates.find(candidate => fs.existsSync(candidate));
        if (!filename) throw new ProviderRequestError('Update SillyTavern to a version with Vertex AI authentication support.', 400);
        googleModulePromise = import(pathToFileURL(filename).href);
    }
    return googleModulePromise;
}

function getCacheKey(request, source, variant) {
    const userRoot = String(request.user?.directories?.root || 'unknown');
    return `${userRoot}\u0000${source}\u0000${variant}`;
}

function getCached(key) {
    const entry = cache.get(key);
    if (!entry || Date.now() - entry.createdAt >= CACHE_TTL_MS) {
        cache.delete(key);
        return null;
    }

    return entry.value;
}

function setCached(key, value) {
    cache.set(key, { createdAt: Date.now(), value });
}

export async function init(router, { loadSecrets = loadSecretModule, loadGoogle = loadGoogleModule } = {}) {
    router.get('/ready', (_request, response) => response.json({ version: '1.2.0' }));
    router.post('/models', async (request, response) => {
        const source = typeof request.body?.source === 'string' ? request.body.source : '';
        const provider = getProvider(source);

        if (!provider || !['openai', 'claude', 'makersuite', 'vertexai', 'deepseek', 'minimax', 'moonshot', 'xai', 'zai'].includes(source)) {
            return response.status(400).json({ error: 'Unsupported provider.' });
        }

        if (!request.user?.directories) {
            return response.status(401).json({ error: 'A signed-in SillyTavern user is required.' });
        }

        const variant = validateVariant(provider, request.body?.variant);
        let cacheKey = getCacheKey(request, source, variant);
        const force = request.body?.force === true;

        try {
            const config = source === 'vertexai' ? vertexConfig(request.body) : null;
            const { readSecret } = await loadSecrets();
            const secretKey = config?.vertexai_auth_mode === 'full' ? 'vertexai_service_account_json' : provider.secretKey;
            const apiKey = readSecret(request.user.directories, secretKey);
            cacheKey += JSON.stringify(config) + createHash('sha256').update(String(apiKey || '')).digest('hex');
            if (!force) {
                const cached = getCached(cacheKey);
                if (cached) return response.json({ ...cached, cached: true });
            }
            let result;
            if (config) {
                const { getVertexAIAuth } = await loadGoogle();
                let auth;
                try {
                    // Pass only vetted settings; never forward reverse_proxy or browser credentials.
                    auth = await getVertexAIAuth({ user: request.user, body: config });
                } catch {
                    throw new ProviderRequestError('Vertex AI authentication failed. Check the credentials saved in SillyTavern.', 401);
                }
                result = await discoverVertexModels({ config, auth });
            } else {
                result = await discoverModels({ source, variant, apiKey });
            }
            const payload = { ...result, cached: false };
            setCached(cacheKey, payload);
            return response.json(payload);
        } catch (error) {
            if (error instanceof ProviderRequestError) {
                return response.status(error.status).json({ error: error.message });
            }

            console.error('[Dynamic Model Discovery] Failed to discover models:', error);
            return response.status(500).json({ error: 'The server plugin could not read SillyTavern configuration.' });
        }
    });
}

export function exit() {
    cache.clear();
}
