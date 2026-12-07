/**
 * ST-OneForOne — SillyTavern adapter
 *
 * Two jobs, both applied only to the outgoing `generate_data.messages`:
 *
 * 1. Keep media from the current turn and mask media from older turns.
 * 2. Optionally restore current-turn media when a preset rebuilds the prompt
 *    and drops the attachment. The restore mode is opt-in because moving an
 *    image can change how a jailbreak preset reads the final tokens.
 *
 * Nothing here deletes a message, mutates the event's `chat` array, or writes
 * to the chat archive. The original message objects are never modified.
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
    INJECTION_MODES,
    MEDIA_MASK_TEXT,
    MEDIA_NOTE_TEXT,
    contentPartsOf,
    countImages,
    findUserIndexAfterText,
    findUserIndexByText,
    isImagePart,
    isMediaPart,
    lastUserIndex,
    maskMediaExceptLast,
    messageTextOf,
    restoreMedia,
} from './core.js';
import { clearMediaCache, mediaItemsToParts } from './media.js';
import {
    applyTransportProjection,
    clearPendingTransport,
    createMessagesSnapshot,
    detectMessagesRewrite,
    getLastTransportReport,
    getPendingTransport,
    getTransportInstallInfo,
    hasPendingTransport,
    installFetchBridge,
    mediaPartSignature,
    setPendingTransport,
} from './transport.js';

export const MODULE_NAME = 'ST-OneForOne';
export const VERSION = '0.5.1';

export const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    restore: false,
    injection: 'auto',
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
        restore: stored.restore === true,
        injection: INJECTION_MODES.includes(stored.injection)
            ? stored.injection
            : DEFAULT_SETTINGS.injection,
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
 * Returns the live attachment list for the last user message. This is the
 * authoritative source for the restore feature; prompt contents are not.
 *
 * @param {Array<object>|undefined} chat
 * @returns {Array<object|string>}
 */
export function currentMediaItems(chat) {
    if (!Array.isArray(chat)) {
        return [];
    }

    for (let index = chat.length - 1; index >= 0; index -= 1) {
        if (!chat[index]?.is_user) {
            continue;
        }
        const media = chat[index]?.extra?.media;
        return Array.isArray(media) ? media.slice() : [];
    }

    return [];
}

/**
 * Text of the live last user message (`ctx.chat`), used to find the same
 * message after a preset has rebuilt and appended its own prompt entries.
 *
 * @param {Array<object>|undefined} chat
 * @returns {string}
 */
export function currentUserText(chat, substituteParams = null) {
    if (!Array.isArray(chat)) {
        return '';
    }

    for (let index = chat.length - 1; index >= 0; index -= 1) {
        if (!chat[index]?.is_user) {
            continue;
        }

        const raw = typeof chat[index]?.mes === 'string' ? chat[index].mes : '';
        if (!raw || typeof substituteParams !== 'function') {
            return raw;
        }

        // The prompt builder substitutes macros such as {{user}}. Matching the
        // raw text against the built prompt would then fail and fall back to
        // "last user", which is exactly the preset-entry trap.
        try {
            const replaced = substituteParams(raw);
            return typeof replaced === 'string' ? replaced : raw;
        } catch {
            return raw;
        }
    }

    return '';
}

/**
 * Text of the message right before the live current user message. Used as a
 * fallback anchor when the current user message is image-only and therefore
 * has no text to match.
 *
 * @param {Array<object>|undefined} chat
 * @param {Function|null} [substituteParams]
 * @returns {string}
 */
export function currentUserPreviousText(chat, substituteParams = null) {
    if (!Array.isArray(chat)) {
        return '';
    }

    let userIndex = -1;
    for (let index = chat.length - 1; index >= 0; index -= 1) {
        if (chat[index]?.is_user) {
            userIndex = index;
            break;
        }
    }
    if (userIndex <= 0) {
        return '';
    }

    for (let index = userIndex - 1; index >= 0; index -= 1) {
        const raw = typeof chat[index]?.mes === 'string' ? chat[index].mes.trim() : '';
        if (!raw) {
            continue;
        }
        if (typeof substituteParams !== 'function') {
            return raw;
        }
        try {
            const replaced = substituteParams(raw);
            return typeof replaced === 'string' ? replaced : raw;
        } catch {
            return raw;
        }
    }

    return '';
}

function normalizedText(value) {
    return String(value ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * Finds the image parts that SillyTavern itself already inlined for the live
 * user turn. Reusing them avoids a second fetch of the raw attachment and
 * keeps SillyTavern's compression/quality settings. If the prompt no longer
 * contains the live image (a preset removed it before this event), returns an
 * empty array so the caller can fall back to the live `extra.media` source.
 *
 * @param {Array<object>} messages
 * @param {string[]} anchorTexts raw and macro-substituted live user text
 * @param {string[]} previousTexts raw and substituted preceding message text
 * @param {number} expected number of live images
 * @returns {Array<object>}
 */
export function promptImagesForCurrentTurn(
    messages,
    anchorTexts = [],
    previousTexts = [],
    expected = 0,
) {
    if (!Array.isArray(messages) || expected <= 0) {
        return [];
    }

    const candidates = [];
    const addCandidate = index => {
        if (index >= 0 && !candidates.includes(index)) {
            candidates.push(index);
        }
    };

    addCandidate(findUserIndexAfterText(messages, previousTexts));
    addCandidate(findUserIndexByText(messages, anchorTexts));

    const imagesAt = index => {
        const parts = contentPartsOf(messages[index]);
        return Array.isArray(parts) ? parts.filter(isImagePart) : [];
    };

    for (const index of candidates) {
        const images = imagesAt(index);
        if (images.length >= expected) {
            return images.slice(-expected);
        }
    }

    // Image-only first turn: there is no text anchor. Only inspect the last
    // user message. Scanning further back would happily pick a historical
    // image when the live image was already stripped from the prompt.
    const wantsText = anchorTexts.some(text => normalizedText(text) !== '');
    const lastUser = lastUserIndex(messages);
    if (lastUser >= 0) {
        const images = imagesAt(lastUser);
        if (images.length >= expected) {
            if (!wantsText) {
                return images.slice(-expected);
            }
            const text = normalizedText(messageTextOf(messages[lastUser]));
            const matches = anchorTexts.some(anchor => {
                const wanted = normalizedText(anchor);
                return wanted !== '' && (text === wanted || text.includes(wanted));
            });
            if (matches) {
                return images.slice(-expected);
            }
        }
    }

    return [];
}

/**
 * Applies the projection to a CHAT_COMPLETION_SETTINGS_READY payload.
 * The payload can be `generate_data` itself or an object wrapping it.
 *
 * When `settings.restore` is true, current-turn images are materialized to
 * data URLs and re-inserted with the selected strategy. If materialization
 * produces no usable part, the normal mask-only projection is used instead.
 *
 * @param {object} eventData
 * @param {{ enabled?: boolean, restore?: boolean, injection?: string }} [settings]
 * @param {object|null} [ctx]
 * @param {{ fetchImpl?: Function, readAsDataUrl?: Function }} [deps] test seams
 * @returns {Promise<object>} report
 */
export async function applySettingsReadyToEvent(
    eventData,
    settings = DEFAULT_SETTINGS,
    ctx = getHostContext(),
    deps = {},
) {
    // A request is starting. Never let a previous request's media leak into
    // this one if the preset bypasses the transport bridge.
    clearPendingTransport();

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

    if (settings.restore === true && stats.currentImages > 0) {
        const anchorText = [
            currentUserText(ctx?.chat),
            currentUserText(ctx?.chat, ctx?.substituteParams),
        ];
        const anchorPreviousText = [
            currentUserPreviousText(ctx?.chat),
            currentUserPreviousText(ctx?.chat, ctx?.substituteParams),
        ];

        // SillyTavern has already inlined and compressed the live images into
        // the prompt at this point. Prefer those parts: fetching the raw
        // attachment a second time can be slow, can exceed the transport size
        // limit, or can yield a remote URL the backend cannot read.
        const promptImages = promptImagesForCurrentTurn(
            messages,
            anchorText,
            anchorPreviousText,
            stats.currentImages,
        );

        let usable = promptImages.filter(part => isMediaPart(part));
        let mediaReport;

        if (usable.length > 0) {
            mediaReport = {
                requested: stats.currentImages,
                images: usable.length,
                inlined: usable.length,
                remote: 0,
                skipped: 0,
                failed: 0,
                source: 'prompt',
            };
        } else {
            const items = currentMediaItems(ctx?.chat);
            const materialized = await mediaItemsToParts(items, deps);
            usable = materialized.parts.filter(part => isMediaPart(part));
            mediaReport = { ...materialized.report, source: 'chat' };
        }

        if (usable.length > 0) {
            const restored = restoreMedia(messages, usable, {
                mode: settings.injection,
                anchorText,
                anchorPreviousText,
            });
            const finalMessages = restored.changed ? restored.messages : messages;

            if (restored.changed) {
                generateData.messages = restored.messages;
            }

            // Some presets replace the entire messages array inside their own
            // fetch hook, after this event. Keep the parts and a structural
            // snapshot so the transport bridge can recognise that replacement
            // and put the image into the final body.
            setPendingTransport({
                parts: usable,
                messages: finalMessages,
                anchorText,
                anchorPreviousText,
                mode: settings.injection,
            });

            return {
                ...restored.report,
                totalMedia: stats.total,
                totalImages: stats.totalImages,
                currentMedia: stats.current,
                currentImages: stats.currentImages,
                historyMedia: stats.total - stats.current,
                historyImages: stats.totalImages - stats.currentImages,
                media: mediaReport,
            };
        }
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

function syncControls(container, ctx) {
    const settings = getSettings(ctx);

    const enabled = container.querySelector('#ofo_enabled');
    if (enabled) {
        enabled.checked = settings.enabled;
    }

    const restore = container.querySelector('#ofo_restore');
    if (restore) {
        restore.checked = settings.restore;
    }

    const injection = container.querySelector('#ofo_injection');
    if (injection) {
        injection.value = settings.injection;
        injection.disabled = !settings.restore;
    }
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
                <label class="checkbox_label" for="ofo_restore">
                    <input id="ofo_restore" type="checkbox" />
                    <span>预设重建后补回本轮图片</span>
                </label>
                <small class="ofo_note">仅对会重建 messages、导致图片丢失的预设开启。默认关闭。</small>
                <label class="ofo_field" for="ofo_injection">
                    <span>注入位置</span>
                    <select id="ofo_injection">
                        <option value="auto">自动（最小改动）</option>
                        <option value="merge">并入本轮 user（找不到时最后一条）</option>
                        <option value="before-tail">插在尾部工具块前</option>
                        <option value="append">末尾追加 user</option>
                    </select>
                </label>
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
        syncControls(document.getElementById(SETTINGS_ID), ctx);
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
    syncControls(container, ctx);

    const enabled = container.querySelector('#ofo_enabled');
    if (enabled) {
        enabled.addEventListener('change', () => {
            const settings = getSettings(ctx);
            settings.enabled = Boolean(enabled.checked);
            writeSettings(ctx, settings);
            lastReport = null;
            syncControls(container, ctx);
            updateStatus(ctx);
        });
    }

    const restore = container.querySelector('#ofo_restore');
    if (restore) {
        restore.addEventListener('change', () => {
            const settings = getSettings(ctx);
            settings.restore = Boolean(restore.checked);
            writeSettings(ctx, settings);
            lastReport = null;
            syncControls(container, ctx);
            updateStatus(ctx);
        });
    }

    const injection = container.querySelector('#ofo_injection');
    if (injection) {
        injection.addEventListener('change', () => {
            const settings = getSettings(ctx);
            settings.injection = INJECTION_MODES.includes(injection.value)
                ? injection.value
                : DEFAULT_SETTINGS.injection;
            writeSettings(ctx, settings);
            lastReport = null;
            syncControls(container, ctx);
        });
    }

    updateStatus(ctx);
    return true;
}

async function handleSettingsReady(eventData) {
    const ctx = getHostContext();

    try {
        const report = await applySettingsReadyToEvent(
            eventData,
            getSettings(ctx),
            ctx,
        );
        lastReport = report;
    } catch (error) {
        console.error('[ST-OneForOne] restore failed', error);
        lastReport = {
            ...emptyReport('error'),
            error: error instanceof Error ? error.message : String(error),
        };
    }

    updateStatus(ctx);
}

function handleChatChanged() {
    clearMediaCache();
    clearPendingTransport();
    lastReport = null;
    updateStatus(getHostContext());
}

function installTransportBridge() {
    return installFetchBridge({
        target: globalThis,
        onReport(report) {
            lastReport = {
                ...(lastReport || {}),
                transport: report,
            };
        },
    });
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
            syncControlsById('ofo_enabled', settings.enabled);
            updateStatus(ctx);
        },
        setRestore(value) {
            const ctx = getHostContext();
            const settings = getSettings(ctx);
            settings.restore = Boolean(value);
            writeSettings(ctx, settings);
            syncControlsById('ofo_restore', settings.restore);
            updateStatus(ctx);
        },
        report: () => ({
            installed,
            version: VERSION,
            settings: getSettings(getHostContext()),
            lastReport,
            transport: getLastTransportReport(),
            transportInstall: getTransportInstallInfo(),
            pendingTransport: hasPendingTransport(),
            stats: chatMediaStats(getHostContext()?.chat),
        }),
        applySettingsReadyToEvent,
        applyTransportProjection,
        detectMessagesRewrite,
        createMessagesSnapshot,
        mediaPartSignature,
        setPendingTransport,
        clearPendingTransport,
        getPendingTransport,
        installTransportBridge,
        chatMediaStats,
        currentMediaItems,
        currentUserText,
        currentUserPreviousText,
        maskMediaExceptLast,
        restoreMedia,
        mediaItemsToParts,
        isMediaPart,
        countImages,
        MEDIA_MASK_TEXT,
        MEDIA_NOTE_TEXT,
        INJECTION_MODES,
    };

    globalThis.__oneForOne = api;
}

function syncControlsById(id, checked) {
    if (typeof document === 'undefined') {
        return;
    }
    const element = document.getElementById(id);
    if (element) {
        element.checked = Boolean(checked);
    }
    const container = document.getElementById(SETTINGS_ID);
    if (container) {
        syncControls(container, getHostContext());
    }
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
    installTransportBridge();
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
