import { eventSource, event_types, getRequestHeaders, saveSettingsDebounced } from '../../../../script.js';
import { extension_settings } from '../../../extensions.js';
import { oai_settings, model_list } from '../../../openai.js';
import { SECRET_KEYS, secret_state } from '../../../secrets.js';
import { MODEL_PRESETS } from './presets.js';

const MODULE_NAME = 'dynamic-models';
const CACHE_MS = 5 * 60 * 1000;
const RETRY_MS = 30 * 1000;
const API_PATH = '/api/plugins/sillydroid-dynamic-models/models';
const PROVIDERS = {
    openai: { field: 'openai', key: SECRET_KEYS.OPENAI },
    claude: { field: 'claude', key: SECRET_KEYS.CLAUDE },
    makersuite: { field: 'google', key: SECRET_KEYS.MAKERSUITE },
    vertexai: { field: 'vertexai', key: SECRET_KEYS.VERTEXAI },
    deepseek: { field: 'deepseek', key: SECRET_KEYS.DEEPSEEK },
    minimax: { field: 'minimax', key: SECRET_KEYS.MINIMAX, endpoint: 'minimax_endpoint', defaultEndpoint: 'global' },
    moonshot: { field: 'moonshot', key: SECRET_KEYS.MOONSHOT },
    xai: { field: 'xai', key: SECRET_KEYS.XAI },
    zai: { field: 'zai', key: SECRET_KEYS.ZAI, endpoint: 'zai_endpoint', defaultEndpoint: 'common' },
};
const menus = new Map();
const results = new Map();
const pending = new Map();
const failedAt = new Map();
const sourceSelect = () => document.getElementById('chat_completion_source');
const nativeFetch = window.fetch;
let wrappedFetch;
let installed = false;

function setCatalogModelMetadata(source, models) {
    if (source !== oai_settings.chat_completion_source) return;
    const presetModels = enabledFor(source) ? MODEL_PRESETS[source].models : [];
    model_list.splice(0, model_list.length, ...(models.length ? models : presetModels));
}

// SillyTavern 1.19.0 has no public hook to disable only the native model-list request.
function interceptNativeCatalog() {
    wrappedFetch = function (input, options) {
        const url = new URL(typeof input === 'string' ? input : input?.url ?? input, window.location.href);
        if (url.origin === window.location.origin && url.pathname === '/api/backends/chat-completions/status'
            && options?.method?.toUpperCase() === 'POST' && typeof options.body === 'string') {
            try {
                const source = JSON.parse(options.body).chat_completion_source;
                if (enabledFor(source)) return Promise.resolve(Response.json({ bypass: true }));
            } catch {
                // Forward unrecognized requests unchanged.
            }
        }
        return nativeFetch.call(window, input, options);
    };
    window.fetch = wrappedFetch;
}

const settings = () => extension_settings[MODULE_NAME] ??= { enabled: true };
const enabledFor = source => installed && settings().enabled !== false && menus.has(source);

function getConnection(source, provider) {
    const proxy = source !== 'minimax' && Boolean(oai_settings.reverse_proxy);
    const body = { source };
    let credential = provider.key;
    if (provider.endpoint) body.variant = oai_settings[provider.endpoint] || provider.defaultEndpoint;
    if (source === 'vertexai') {
        body.vertexai_auth_mode = oai_settings.vertexai_auth_mode || 'express';
        body.vertexai_region = oai_settings.vertexai_region || 'us-central1';
        body.vertexai_express_project_id = oai_settings.vertexai_express_project_id || '';
        if (body.vertexai_auth_mode === 'full') credential = SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT;
    }
    return { body, credential, proxy, key: JSON.stringify(body) };
}

function showStatus(menu, text, state = '') {
    menu.status.textContent = text;
    menu.status.dataset.state = state;
}

function renderModels(source, online = []) {
    const menu = menus.get(source);
    const { provider, select, preset } = menu;
    const setting = provider.field + '_model';
    const selected = oai_settings[setting] || preset.defaultModel;
    const onlineIds = new Set(online.map(model => model.id));
    const presets = preset.models.filter(model => !onlineIds.has(model.id));
    const outsideLists = selected && !onlineIds.has(selected) && !preset.models.some(model => model.id === selected);
    const groups = [
        { text: '在线模型', children: online.map(model => ({ id: model.id, text: model.displayName || model.id })) },
        { text: online.length ? '包内预置 · 本次在线未返回' : '包内预置',
            children: presets.map(model => ({ id: model.id, text: model.label })) },
        { text: '当前选择', children: outsideLists ? [{ id: selected, text: selected + '（未在当前列表）' }] : [] },
    ].filter(group => group.children.length > 0);

    const signature = JSON.stringify(groups);
    if (signature === menu.signature && select.value === selected) return;
    menu.signature = signature;
    menu.groups = groups;
    select.replaceChildren();
    for (const group of groups) {
        const element = document.createElement('optgroup');
        element.label = group.text;
        for (const model of group.children) element.append(new Option(model.text, model.id));
        select.append(element);
    }
    select.value = selected;
    $(select).trigger('change.select2');
    // Select2 only renders its results on a query event. Refresh them in place with the current search text.
    const widget = $(select).data('select2');
    if (widget?.isOpen()) widget.trigger('query', { term: menu.term });
}

function readCachedModels(source) {
    const menu = menus.get(source);
    const connection = getConnection(source, menu.provider);
    const entry = connection.proxy || !secret_state[connection.credential] ? undefined : results.get(connection.key);
    const models = entry?.models ?? [];
    renderModels(source, models);
    setCatalogModelMetadata(source, models);
    return { connection, entry };
}

async function refreshProvider(source, force = false) {
    if (source !== oai_settings.chat_completion_source || !enabledFor(source)) return;
    const menu = menus.get(source);
    const { connection, entry } = readCachedModels(source);
    if (connection.proxy) {
        showStatus(menu, '代理模式显示包内预置。');
        return;
    }
    if (!secret_state[connection.credential]) {
        showStatus(menu, '');
        return;
    }
    if (!force && entry && Date.now() - entry.at < CACHE_MS) {
        showStatus(menu, '在线模型 ' + entry.models.length + ' 个（缓存）');
        return;
    }
    if (pending.has(connection.key)) return pending.get(connection.key).task;
    if (!force && Date.now() - (failedAt.get(connection.key) ?? 0) < RETRY_MS) return;
    showStatus(menu, '正在获取在线模型…');
    const controller = new AbortController();
    const isCurrent = () => !controller.signal.aborted && enabledFor(source)
        && source === oai_settings.chat_completion_source
        && getConnection(source, menu.provider).key === connection.key
        && !getConnection(source, menu.provider).proxy;
    const task = (async () => {
        try {
            const response = await fetch(API_PATH, {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({ ...connection.body, force }),
                cache: 'no-store',
                signal: controller.signal,
            });
            const payload = await response.json();
            if (!response.ok || !Array.isArray(payload.models) || !payload.models.length) {
                throw new Error(payload.error || '接口未返回模型');
            }
            if (!controller.signal.aborted) {
                results.set(connection.key, { at: Date.now(), models: payload.models });
                failedAt.delete(connection.key);
            }
            if (!isCurrent()) return;
            readCachedModels(source);
            showStatus(menu, '已获取 ' + payload.models.length + ' 个在线模型' + (payload.catalog ? '（发布者目录）' : ''));
        } catch (error) {
            if (controller.signal.aborted) return;
            failedAt.set(connection.key, Date.now());
            if (isCurrent()) showStatus(menu, '在线列表获取失败，已保留原列表。' + error.message, 'error');
        } finally {
            if (pending.get(connection.key)?.controller === controller) pending.delete(connection.key);
        }
    })();
    pending.set(connection.key, { controller, task });
    return task;
}

function installMenu(source, provider) {
    const select = document.getElementById('model_' + provider.field + '_select');
    if (!select) return;
    const option = [...sourceSelect().options].find(item => item.value === source);
    if (!option) return;
    const controls = document.createElement('div');
    controls.className = 'dmd-provider-controls';
    const refresh = document.createElement('button');
    refresh.type = 'button';
    refresh.className = 'menu_button';
    refresh.textContent = '立即刷新模型';
    refresh.addEventListener('click', () => void refreshProvider(source, true));
    const status = document.createElement('small');
    status.className = 'dmd-provider-status';
    status.setAttribute('aria-live', 'polite');
    controls.append(refresh, status);
    select.after(controls);

    const menu = { provider, preset: MODEL_PRESETS[source], select, option, controls, status,
        originalLabel: option.textContent, originalOptions: [...select.children].map(child => child.cloneNode(true)),
        signature: '', groups: [], term: '', active: false };
    menus.set(source, menu);
}

function toggleMenus() {
    for (const [source, menu] of menus) {
        const wrapper = $(menu.select);
        const enable = enabledFor(source);
        menu.controls.hidden = !enable;
        if (enable === menu.active) continue;
        menu.active = enable;
        if (!enable) {
            wrapper.off('.dmd').select2('destroy');
            menu.option.textContent = menu.originalLabel;
            menu.select.replaceChildren(...menu.originalOptions.map(child => child.cloneNode(true)));
            menu.select.value = oai_settings[menu.provider.field + '_model'];
            menu.signature = '';
            setCatalogModelMetadata(source, []);
            continue;
        }
        menu.option.textContent = menu.preset.label;
        readCachedModels(source);
        wrapper.select2({
            width: '100%',
            dropdownAutoWidth: true,
            language: { noResults: () => '没有匹配的模型', searching: () => '正在查找…' },
            ajax: {
                transport(params, success) {
                    menu.term = String(params.data?.term || '');
                    const query = menu.term.trim().toLowerCase();
                    const matching = menu.groups.map(group => ({
                        text: group.text,
                        children: group.children.filter(model => !query || (model.text + ' ' + model.id).toLowerCase().includes(query)),
                    })).filter(group => group.children.length);
                    queueMicrotask(() => success({ results: matching }));
                },
            },
        }).on('select2:opening.dmd', () => {
            menu.term = '';
            if (enabledFor(source)) void refreshProvider(source);
        });
    }
}

function refreshActiveView() {
    const source = oai_settings.chat_completion_source;
    if (!enabledFor(source)) return;
    const { entry } = readCachedModels(source);
    showStatus(menus.get(source), entry ? '在线模型 ' + entry.models.length + ' 个（缓存）' : '');
}

function installSettingsPanel() {
    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!host) return;
    const panel = document.createElement('label');
    panel.className = 'checkbox_label';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = settings().enabled !== false;
    checkbox.addEventListener('change', () => {
        settings().enabled = checkbox.checked;
        for (const request of pending.values()) request.controller.abort();
        pending.clear();
        toggleMenus();
        saveSettingsDebounced();
    });
    panel.append(checkbox, document.createTextNode('动态模型目录 · 打开模型菜单时检查更新'));
    host.append(panel);
}

jQuery(async () => {
    try {
        const response = await nativeFetch.call(window, '/api/plugins/sillydroid-dynamic-models/ready', { cache: 'no-store' });
        if (!response.ok || (await response.json()).version !== '1.2.0') return;
    } catch {
        return;
    }
    for (const [source, provider] of Object.entries(PROVIDERS)) installMenu(source, provider);
    installed = true;
    interceptNativeCatalog();
    toggleMenus();
    installSettingsPanel();
    eventSource.on(event_types.CHATCOMPLETION_SOURCE_CHANGED, refreshActiveView);
    // The original Kimi selection path expects model metadata even for a preloaded preset.
    refreshActiveView();
    eventSource.on(event_types.APP_READY, refreshActiveView);
    for (const event of [event_types.SECRET_WRITTEN, event_types.SECRET_DELETED, event_types.SECRET_ROTATED, event_types.SECRET_EDITED]) {
        eventSource.on(event, () => {
            for (const request of pending.values()) request.controller.abort();
            pending.clear();
            results.clear();
            failedAt.clear();
            refreshActiveView();
        });
    }
    $('#minimax_endpoint, #zai_endpoint, #vertexai_auth_mode, #vertexai_region, #vertexai_express_project_id, #openai_reverse_proxy, #openai_proxy_preset')
        .on('input.dmd change.dmd', () => queueMicrotask(refreshActiveView));
});

