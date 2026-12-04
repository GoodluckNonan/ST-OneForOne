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
 * Current-turn media is determined from the live chat (`ctx.chat`) rather than
 * from "the last user message in the prompt". Prompts and presets may append a
 * final user/system instruction after the chat history; trusting the prompt's
 * last user would then hide the real current image as well.
 *
 * The host is accessed through globalThis.SillyTavern.getContext(), so this
 * file works both from public/scripts/extensions/ST-OneForOne and from
 * public/scripts/extensions/third-party/ST-OneForOne.
 */

import {
    MEDIA_MASK_TEXT,
    countImages,
    isMediaPart,
    maskMediaExceptLast,
} from './core.js';

export const MODULE_NAME = 'ST-OneForOne';
export const VERSION = '0.3.0';

export const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
});

const STATUS_ID = 'ofo_status';
const SETTINGS_ID = 'ofo_settings';
const MAX_RENDER_RETRIES = 20;
const RENDER_RETRY_DELAY = 500;

let initialized = false;
let installed = false;
let lastReport = null;
let renderRetries = 0;
let fallbackSettings = { ...DEFAULT_SETTINGS };

export function getHostContext() {
    try {
        return globalThis.SillyTavern?.getContext?.() ?? null;
    } catch (error) {
        console.error('[ST-OneForOne] getContext failed', error);
        return null;
    }
}

function readSettings(ctx) {
    const store = ctx?.extensionSettings;
    if (!store) {
        return { ...fallbackSettings };
    }

    if (!store[MODULE_NAME] || typeof store[MODULE_NAME] !== 'object') {
        store[MODULE_NAME] = { ...DEFAULT_SETTINGS };
    }

    const stored = store[MODULE_NAME];
    if ('debug' in stored) {
        delete stored.debug;
    }

    return {
        ...DEFAULT_SETTINGS,
        ...stored,
        enabled: stored.enabled !== false,
    };
}

export function getSettings(ctx = getHostContext()) {
    return readSettings(ctx);
}

function persistSettings(ctx) {
    try {
        ctx?.saveSettingsDebounced?.();
    } catch (error) {
        console.error('[ST-OneForOne] saveSettingsDebounced failed', error);
    }
}

function writeSettings(ctx, settings) {
    const store = ctx?.extensionSettings;
    if (store) {
        store[MODULE_NAME] = { ...settings };
    } else {
        fallbackSettings = { ...settings };
    }
    persistSettings(ctx);
}

function generateDataOf(eventData) {
    if (!eventData || typeof eventData !== 'object') {
        return null;
    }
    if (Array.isArray(eventData.messages)) {
        return eventData;
    }
    if (eventData.generate_data && Array.isArray(eventData.generate_data.messages)) {
        return eventData.generate_data;
    }
    return null;
}

function emptyReport(reason, messages = []) {
    const length = Array.isArray(messages) ? messages.length : 0;
    return {
        changed: false,
        reason,
        messagesBefore: length,
        messagesAfter: length,
        totalMedia: 0,
        totalImages: 0,
        currentMedia: 0,
        currentImages: 0,
        historyMedia: 0,
        historyImages: 0,
        preservedMedia: 0,
        preservedImages: 0,
        maskedMedia: 0,
        maskedImages: 0,
        keptMedia: 0,
        keptImages: 0,
    };
}

function isImageMedia(media) {
    const type = typeof media?.type === 'string' ? media.type.toLowerCase() : '';
    return !type || type.startsWith('image');
}

/**
 * Counts media in the live chat. `current` is the media attached to the last
 * user message — the message that starts the turn being generated. Assistant
 * messages after it (including a reply being regenerated) are not current
 * attachments; they are history by the time the next request is built.
 *
 * @param {Array<object>|undefined} chat
 * @returns {{ available: boolean, hasUser: boolean, total: number, totalImages: number, current: number, currentImages: number }}
 */
export function chatMediaStats(chat) {
    const stats = {
        available: false,
        hasUser: false,
        total: 0,
        totalImages: 0,
        current: 0,
        currentImages: 0,
    };

    if (!Array.isArray(chat)) {
        return stats;
    }

    stats.available = true;

    let lastUser = -1;
    for (let index = chat.length - 1; index >= 0; index -= 1) {
        if (chat[index]?.is_user) {
            lastUser = index;
            break;
        }
    }
    stats.hasUser = lastUser >= 0;

    for (let index = 0; index < chat.length; index += 1) {
        const media = chat[index]?.extra?.media;
        if (!Array.isArray(media)) {
            continue;
        }

        for (const item of media) {
            stats.total += 1;
            const image = isImageMedia(item);
            if (image) {
                stats.totalImages += 1;
            }
            if (index === lastUser) {
                stats.current += 1;
                if (image) {
                    stats.currentImages += 1;
                }
            }
        }
    }

    return stats;
}

/**
 * Applies the projection to a CHAT_COMPLETION_SETTINGS_READY payload.
 * The payload can be `generate_data` itself or an object wrapping it.
 *
 * @param {object} eventData
 * @param {{ enabled?: boolean }} [settings]
 * @param {object|null} [ctx]
 * @returns {object} report
 */
export function applySettingsReadyToEvent(eventData, settings = DEFAULT_SETTINGS, ctx = getHostContext()) {
    const generateData = generateDataOf(eventData);

    if (!generateData) {
        return emptyReport('no-messages');
    }
    if (!settings || settings.enabled === false) {
        return emptyReport('disabled', generateData.messages);
    }

    const messages = generateData.messages;
    if (!Array.isArray(messages) || messages.length === 0) {
        return emptyReport('no-messages', messages);
    }

    const stats = chatMediaStats(ctx?.chat);

    // Without the live chat we cannot tell current from historical. Doing
    // nothing is safer than hiding the image the user just sent.
    if (!stats.available || !stats.hasUser) {
        return emptyReport('no-chat', messages);
    }
    if (stats.total === 0) {
        return emptyReport('no-media', messages);
    }

    const result = maskMediaExceptLast(messages, stats.current);
    if (result.changed) {
        generateData.messages = result.messages;
    }

    return result.report;
}

function updateStatus(ctx = getHostContext()) {
    if (typeof document === 'undefined') {
        return;
    }

    const element = document.getElementById(STATUS_ID);
    if (!element) {
        return;
    }

    const settings = getSettings(ctx);
    if (!settings.enabled) {
        element.textContent = '已停用';
        return;
    }

    const stats = chatMediaStats(ctx?.chat);
    element.textContent = `本轮 ${stats.currentImages}/全部 ${stats.totalImages}`;
}

function buildSettingsPanel() {
    const container = document.createElement('div');
    container.id = SETTINGS_ID;
    container.className = 'extension_container ofo-settings ofo_container';
    container.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>ST-OneForOne</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <label class="checkbox_label" for="ofo_enabled">
                    <input id="ofo_enabled" type="checkbox" />
                    <span>只发送本轮媒体</span>
                </label>
                <small class="ofo_note">历史图片/视频/音频不会进入请求；不删除消息，不改存档。</small>
                <div id="${STATUS_ID}" class="ofo_status">本轮 0/全部 0</div>
            </div>
        </div>
    `;
    return container;
}

export function renderSettingsPanel(ctx = getHostContext()) {
    if (typeof document === 'undefined') {
        return false;
    }
    if (document.getElementById(SETTINGS_ID)) {
        updateStatus(ctx);
        return true;
    }

    const parent = document.getElementById('extensions_settings')
        || document.getElementById('extensions_settings2');
    if (!parent) {
        if (renderRetries < MAX_RENDER_RETRIES) {
            renderRetries += 1;
            setTimeout(() => renderSettingsPanel(ctx), RENDER_RETRY_DELAY);
        }
        return false;
    }

    renderRetries = 0;
    const container = buildSettingsPanel();
    parent.append(container);

    const checkbox = container.querySelector('#ofo_enabled');
    if (checkbox) {
        checkbox.checked = getSettings(ctx).enabled;
        checkbox.addEventListener('change', () => {
            const settings = getSettings(ctx);
            settings.enabled = Boolean(checkbox.checked);
            writeSettings(ctx, settings);
            lastReport = null;
            updateStatus(ctx);
        });
    }

    updateStatus(ctx);
    return true;
}

function handleSettingsReady(eventData) {
    const ctx = getHostContext();
    const report = applySettingsReadyToEvent(eventData, getSettings(ctx), ctx);
    lastReport = report;
    updateStatus(ctx);
}

function handleChatChanged() {
    lastReport = null;
    updateStatus(getHostContext());
}

function installEventHandlers(ctx = getHostContext()) {
    if (installed) {
        return true;
    }
    if (!ctx?.eventSource || !ctx?.eventTypes) {
        return false;
    }

    const readyEvent = ctx.eventTypes.CHAT_COMPLETION_SETTINGS_READY;
    const changedEvent = ctx.eventTypes.CHAT_CHANGED;

    if (readyEvent) {
        ctx.eventSource.on(readyEvent, handleSettingsReady);
    }
    if (changedEvent) {
        ctx.eventSource.on(changedEvent, handleChatChanged);
    }

    installed = true;
    return true;
}

function exposeApi() {
    const api = {
        version: VERSION,
        getSettings: () => getSettings(getHostContext()),
        setEnabled(value) {
            const ctx = getHostContext();
            const settings = getSettings(ctx);
            settings.enabled = Boolean(value);
            writeSettings(ctx, settings);

            if (typeof document !== 'undefined') {
                const checkbox = document.getElementById('ofo_enabled');
                if (checkbox) {
                    checkbox.checked = settings.enabled;
                }
            }
            updateStatus(ctx);
        },
        report: () => ({
            installed,
            version: VERSION,
            settings: getSettings(getHostContext()),
            lastReport,
            stats: chatMediaStats(getHostContext()?.chat),
        }),
        applySettingsReadyToEvent,
        chatMediaStats,
        maskMediaExceptLast,
        isMediaPart,
        countImages,
        MEDIA_MASK_TEXT,
    };

    globalThis.__oneForOne = api;
}

export async function init() {
    if (initialized) {
        return true;
    }

    const ctx = getHostContext();
    if (!ctx) {
        return false;
    }

    initialized = true;
    readSettings(ctx);
    installEventHandlers(ctx);
    renderSettingsPanel(ctx);
    exposeApi();
    return true;
}

const defaultExport = { init };

if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => { init(); }, { once: true });
    } else {
        init();
    }
} else {
    init();
}

export default defaultExport;
