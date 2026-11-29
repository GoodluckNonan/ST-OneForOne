/**
 * ST-OneForOne — SillyTavern adapter
 *
 * Listens to CHAT_COMPLETION_SETTINGS_READY, which fires after SillyTavern has
 * built the final `generate_data` object and immediately before the fetch to
 * `/api/backends/chat-completions/generate`.
 *
 * This adapter never deletes anything from the event's `chat` array. It only
 * assigns a projected messages array to `generate_data.messages`; the original
 * chat array, the chat archive and every message object stay untouched.
 *
 * The host is accessed through globalThis.SillyTavern.getContext(), so this
 * file works both from public/scripts/extensions/ST-OneForOne and from
 * public/scripts/extensions/third-party/ST-OneForOne.
 */

import {
    MEDIA_MASK_TEXT,
    countMediaParts,
    findCurrentTurnStart,
    isMediaPart,
    maskHistoricalMedia,
    summarizeMedia,
} from './core.js';

export const MODULE_NAME = 'ST-OneForOne';
export const VERSION = '0.2.0';

export const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    debug: false,
});

const LOG_PREFIX = '[ST-OneForOne] ';
const STATUS_ID = 'ofo_status';
const SETTINGS_ID = 'ofo_settings';

let initialized = false;
let installed = false;
let lastReport = null;
let fallbackSettings = { ...DEFAULT_SETTINGS };
let settingsRenderRetry = 0;

export function getHostContext() {
    try {
        const host = globalThis.SillyTavern;
        if (host && typeof host.getContext === 'function') {
            return host.getContext();
        }
    } catch (error) {
        console.error(LOG_PREFIX, 'getContext failed', error);
    }
    return null;
}

export function getSettings(ctx = getHostContext()) {
    const store = ctx && ctx.extensionSettings;

    if (!store || typeof store !== 'object') {
        return fallbackSettings;
    }

    let settings = store[MODULE_NAME];

    if (!settings || typeof settings !== 'object') {
        settings = { ...DEFAULT_SETTINGS };
        store[MODULE_NAME] = settings;
    }

    if (typeof settings.enabled !== 'boolean') {
        settings.enabled = DEFAULT_SETTINGS.enabled;
    }
    if (typeof settings.debug !== 'boolean') {
        settings.debug = DEFAULT_SETTINGS.debug;
    }

    fallbackSettings = settings;
    return settings;
}

function persistSettings(ctx) {
    try {
        ctx?.saveSettingsDebounced?.();
    } catch (error) {
        console.error(LOG_PREFIX, 'saveSettingsDebounced failed', error);
    }
}

function log(settings, ...args) {
    if (settings?.debug) {
        console.debug(LOG_PREFIX, ...args);
    }
}

function skippedReport(reason, messages) {
    const summary = summarizeMedia(messages, -1);
    const length = Array.isArray(messages) ? messages.length : 0;

    return {
        changed: false,
        reason,
        anchorIndex: -1,
        anchorRole: '',
        messagesBefore: length,
        messagesAfter: length,
        totalMedia: summary.total,
        currentMedia: summary.total,
        historyMedia: 0,
        preservedMedia: 0,
        maskedMedia: 0,
        keptMedia: summary.total,
    };
}

function generateDataOf(eventData) {
    if (!eventData || typeof eventData !== 'object') {
        return null;
    }

    // CHAT_COMPLETION_SETTINGS_READY emits generate_data directly. Accepting a
    // wrapper as well keeps the adapter easy to call from tests or host code.
    if (Array.isArray(eventData.messages)) {
        return eventData;
    }

    if (eventData.generate_data && Array.isArray(eventData.generate_data.messages)) {
        return eventData.generate_data;
    }

    return null;
}

/**
 * Host-independent event application. Exported so the event contract can be
 * tested without a browser.
 *
 * @param {object} eventData `generate_data`, or an object containing it
 * @param {{ enabled?: boolean }} settings
 * @returns {object} report
 */
export function applySettingsReadyToEvent(eventData, settings = DEFAULT_SETTINGS) {
    const generateData = generateDataOf(eventData);

    if (!generateData) {
        return skippedReport('no-messages', undefined);
    }

    if (!settings || settings.enabled === false) {
        return skippedReport('disabled', generateData.messages);
    }

    const messages = generateData.messages;

    if (!Array.isArray(messages) || messages.length === 0) {
        return skippedReport('no-messages', messages);
    }

    const result = maskHistoricalMedia(messages);

    if (!result.changed) {
        return result.report;
    }

    // This replaces only the outgoing copy. `eventData.chat` and the chat
    // archive are never touched.
    generateData.messages = result.messages;

    return result.report;
}

function handleSettingsReady(eventData) {
    try {
        const ctx = getHostContext();
        const settings = getSettings(ctx);
        const report = applySettingsReadyToEvent(eventData, settings);

        lastReport = report;
        updateStatus(ctx);

        if (report.changed) {
            log(settings, `masked ${report.maskedMedia} historical media, kept ${report.keptMedia}`);
        } else {
            log(settings, `no change (${report.reason})`);
        }
    } catch (error) {
        // Never break a generation because the masker failed.
        console.error(LOG_PREFIX, 'settings handling failed', error);
    }
}

function installEvent(ctx) {
    const eventTypes = ctx?.eventTypes || ctx?.event_types || {};
    const settingsReady = eventTypes.CHAT_COMPLETION_SETTINGS_READY;

    if (!settingsReady || !ctx?.eventSource || typeof ctx.eventSource.on !== 'function') {
        return false;
    }

    ctx.eventSource.on(settingsReady, handleSettingsReady);

    const chatChanged = eventTypes.CHAT_CHANGED;
    if (chatChanged) {
        ctx.eventSource.on(chatChanged, () => {
            lastReport = null;
            updateStatus(ctx);
        });
    }

    installed = true;
    return true;
}

function statusContainer() {
    return document.getElementById('extensions_settings')
        || document.getElementById('extensions_settings2');
}

function statusText(settings) {
    if (!settings.enabled) {
        return '已停用：请求原样发送。';
    }

    if (!lastReport) {
        return '尚未发送请求。';
    }

    switch (lastReport.reason) {
        case 'changed': {
            const preserved = lastReport.preservedMedia > 0
                ? `（含 ${lastReport.preservedMedia} 个系统提示媒体）`
                : '';
            return `上次请求：遮蔽 ${lastReport.maskedMedia} 个历史媒体，保留 ${lastReport.keptMedia} 个本轮媒体${preserved}；消息数量未变。`;
        }
        case 'no-history-media':
            return '上次请求：没有历史轮次媒体，未改动。';
        case 'no-media':
            return '上次请求：没有媒体，未改动。';
        case 'no-anchor':
            return '上次请求：没有可识别的用户消息，未改动。';
        case 'no-messages':
            return '上次请求：消息为空，未改动。';
        case 'disabled':
            return '上次请求：插件已停用，未改动。';
        default:
            return `上次请求：${lastReport.reason || '未改动'}。`;
    }
}

export function updateStatus(ctx = getHostContext()) {
    if (typeof document === 'undefined') {
        return;
    }

    const element = document.getElementById(STATUS_ID);
    if (!element) {
        return;
    }

    element.textContent = statusText(getSettings(ctx));
}

function renderSettingsPanel(ctx) {
    if (typeof document === 'undefined') {
        return;
    }

    const container = statusContainer();
    if (!container) {
        if (settingsRenderRetry < 40) {
            settingsRenderRetry += 1;
            setTimeout(() => renderSettingsPanel(ctx), 250);
        }
        return;
    }

    const settings = getSettings(ctx);
    const existing = document.getElementById(SETTINGS_ID);

    if (existing) {
        const enabled = existing.querySelector('#ofo_enabled');
        const debug = existing.querySelector('#ofo_debug');
        if (enabled) {
            enabled.checked = settings.enabled;
        }
        if (debug) {
            debug.checked = settings.debug;
        }
        updateStatus(ctx);
        return;
    }

    const block = document.createElement('div');
    block.id = SETTINGS_ID;
    block.className = 'ofo-settings';
    block.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>ST-OneForOne</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <label class="checkbox_label" for="ofo_enabled">
                    <input id="ofo_enabled" type="checkbox">
                    <span>只发送本轮媒体（图片/视频/音频）</span>
                </label>
                <small>
                    只改写本次发送给模型的副本，不会删除聊天存档、消息或任何 media 条目。
                    历史媒体会替换为不可见占位文本；最新一条用户消息及其后的媒体保持原样。
                </small>
                <label class="checkbox_label" for="ofo_debug">
                    <input id="ofo_debug" type="checkbox">
                    <span>输出调试日志</span>
                </label>
                <div id="${STATUS_ID}" class="ofo-status">尚未发送请求。</div>
            </div>
        </div>
    `;

    container.appendChild(block);

    const enabled = block.querySelector('#ofo_enabled');
    const debug = block.querySelector('#ofo_debug');

    enabled.checked = settings.enabled;
    debug.checked = settings.debug;

    enabled.addEventListener('change', () => {
        settings.enabled = enabled.checked;
        persistSettings(ctx);
        updateStatus(ctx);
    });

    debug.addEventListener('change', () => {
        settings.debug = debug.checked;
        persistSettings(ctx);
        updateStatus(ctx);
    });

    updateStatus(ctx);
}

function exposeDebugApi() {
    globalThis.__oneForOne = {
        version: VERSION,
        getSettings: () => ({ ...getSettings() }),
        setEnabled(value) {
            const ctx = getHostContext();
            const settings = getSettings(ctx);
            settings.enabled = Boolean(value);
            persistSettings(ctx);

            const input = document.getElementById('ofo_enabled');
            if (input) {
                input.checked = settings.enabled;
            }
            updateStatus(ctx);
        },
        report: () => ({
            installed,
            settings: { ...getSettings() },
            last: lastReport,
        }),
        applySettingsReadyToEvent,
        maskHistoricalMedia,
        isMediaPart,
        findCurrentTurnStart,
        countMediaParts,
        summarizeMedia,
        MEDIA_MASK_TEXT,
    };
}

export async function init(ctx = getHostContext()) {
    if (initialized) {
        return false;
    }

    if (!ctx) {
        return false;
    }

    if (!installEvent(ctx)) {
        return false;
    }

    initialized = true;
    renderSettingsPanel(ctx);
    exposeDebugApi();

    const settings = getSettings(ctx);
    log(settings, `initialized v${VERSION}`);

    return true;
}

function boot(attempt = 0) {
    if (typeof document === 'undefined') {
        return;
    }

    const ctx = getHostContext();

    if (!ctx || !ctx.eventSource) {
        if (attempt < 100) {
            setTimeout(() => boot(attempt + 1), 200);
        }
        return;
    }

    const start = () => {
        init(ctx).catch((error) => {
            console.error(LOG_PREFIX, 'init failed', error);
        });
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', start, { once: true });
    } else {
        start();
    }
}

if (typeof document !== 'undefined') {
    boot();
}

export default {
    init,
    MODULE_NAME,
    VERSION,
    DEFAULT_SETTINGS,
};
