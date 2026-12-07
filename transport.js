/**
 * ST-OneForOne — transport bridge
 *
 * Some presets replace the whole outgoing `messages` array inside their own
 * `fetch` hook. An event-level rewrite cannot survive that: the preset sees the
 * rewritten array, then replaces it with a text-only synthetic chain.
 *
 * This module keeps the current-turn media parts as a one-shot pending payload
 * and exposes a `fetch` wrapper that runs *after* such a preset has rebuilt the
 * body. It detects the rebuild, then puts the pending image(s) back into the
 * final request without deleting messages.
 *
 * Chain order matters:
 *
 *   preset hook -> transport bridge -> native fetch
 *
 * If the bridge is installed before the preset hook, the preset captures the
 * bridge as its `original` and calls it with the rebuilt body. If the bridge is
 * installed afterwards, the bridge is outside and the preset overwrites its
 * work. `installFetchBridge` can re-chain the known Kunlun engine so the bridge
 * ends up inside; the resulting ordering is reported as `inner`/`outer`.
 *
 * This module is DOM-free. It needs `fetch` and optional `target`, so it can be
 * unit-tested with a fake target and copied into another extension.
 */

import {
    MEDIA_NOTE_TEXT,
    contentPartsOf,
    countImageParts,
    countMediaParts,
    injectMedia,
    isMediaPart,
    messageTextOf,
    roleOf,
} from './core.js';

export const GENERATE_ENDPOINT_RE = /\/api\/backends\/(?!text-completions(?:[/?#]|$))[^/]+\/generate(?:[/?#]|$)/;

const BRIDGE_MARKER = Symbol.for('ST-OneForOne.transport');
const ATE_HOOK_MARKER = Symbol.for('__ATE_FETCH_HOOK__');

let pendingPayload = null;
let lastTransportReport = null;
let installedBridge = null;

function normalizeText(value) {
    return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function payloadOf(part) {
    if (!part || typeof part !== 'object') {
        return '';
    }

    const image = part.image_url ?? part.imageUrl ?? part.image;
    if (typeof image === 'string') {
        return image;
    }
    if (image && typeof image === 'object' && typeof image.url === 'string') {
        return image.url;
    }

    const video = part.video_url ?? part.videoUrl ?? part.video;
    if (typeof video === 'string') {
        return video;
    }
    if (video && typeof video === 'object' && typeof video.url === 'string') {
        return video.url;
    }

    const audio = part.audio_url ?? part.audioUrl ?? part.audio;
    if (typeof audio === 'string') {
        return audio;
    }
    if (audio && typeof audio === 'object' && typeof audio.url === 'string') {
        return audio.url;
    }

    const inputAudio = part.input_audio ?? part.inputAudio;
    if (typeof inputAudio === 'string') {
        return inputAudio;
    }
    if (inputAudio && typeof inputAudio === 'object') {
        if (typeof inputAudio.data === 'string') {
            return inputAudio.data;
        }
        if (typeof inputAudio.url === 'string') {
            return inputAudio.url;
        }
    }

    if (typeof part.url === 'string') {
        return part.url;
    }
    if (typeof part.uri === 'string') {
        return part.uri;
    }
    if (part.source && typeof part.source === 'object') {
        if (typeof part.source.data === 'string') {
            return part.source.data;
        }
        if (typeof part.source.url === 'string') {
            return part.source.url;
        }
        if (typeof part.source.base64 === 'string') {
            return part.source.base64;
        }
    }
    if (part.inlineData && typeof part.inlineData.data === 'string') {
        return part.inlineData.data;
    }
    if (part.inline_data && typeof part.inline_data.data === 'string') {
        return part.inline_data.data;
    }
    if (typeof part.data === 'string') {
        return part.data;
    }

    return '';
}

/**
 * Stable-enough identity for a media part. Data URLs can be very large, so the
 * signature keeps the length plus the head and tail instead of copying the
 * whole payload into another string.
 */
export function mediaPartSignature(part) {
    const type = typeof part?.type === 'string' ? part.type.toLowerCase() : '';
    const payload = payloadOf(part);
    return `${type}|${payload.length}|${payload.slice(0, 64)}|${payload.slice(-64)}`;
}

function messageMediaSignatures(message) {
    const parts = contentPartsOf(message);
    if (!parts) {
        return [];
    }
    return parts.filter(part => isMediaPart(part)).map(mediaPartSignature);
}

function hasMediaPart(messages, part) {
    const wanted = mediaPartSignature(part);
    for (const message of messages) {
        if (messageMediaSignatures(message).includes(wanted)) {
            return true;
        }
    }
    return false;
}

export function createMessagesSnapshot(messages) {
    const list = Array.isArray(messages) ? messages : [];
    let lastUserText = '';
    let mediaCount = 0;
    let imageCount = 0;

    for (let index = list.length - 1; index >= 0; index -= 1) {
        if (roleOf(list[index]) === 'user') {
            lastUserText = normalizeText(messageTextOf(list[index]));
            break;
        }
    }

    for (const message of list) {
        mediaCount += countMediaParts(message);
        imageCount += countImageParts(message);
    }

    return {
        count: list.length,
        roles: list.map(roleOf),
        lastUserText,
        mediaCount,
        imageCount,
    };
}

/**
 * Detects a preset replacing the whole request. This is intentionally a
 * structural check, not a text diff:
 *
 * - message count changed       -> whole array replaced
 * - role sequence changed      -> array replaced/reordered
 * - last user text changed     -> prompt builder rewrote the current user
 * - image count decreased      -> preset dropped media
 */
export function detectMessagesRewrite(snapshot, messages) {
    const list = Array.isArray(messages) ? messages : null;
    const beforeCount = snapshot?.count ?? 0;
    const afterCount = list ? list.length : 0;

    if (!snapshot) {
        return { rewritten: false, reason: 'no-snapshot', beforeCount, afterCount };
    }
    if (!list) {
        return { rewritten: true, reason: 'not-array', beforeCount, afterCount };
    }
    if (beforeCount !== afterCount) {
        return { rewritten: true, reason: 'message-count', beforeCount, afterCount };
    }

    for (let index = 0; index < list.length; index += 1) {
        if (roleOf(list[index]) !== snapshot.roles[index]) {
            return { rewritten: true, reason: 'role-sequence', beforeCount, afterCount };
        }
    }

    let lastUserText = '';
    for (let index = list.length - 1; index >= 0; index -= 1) {
        if (roleOf(list[index]) === 'user') {
            lastUserText = normalizeText(messageTextOf(list[index]));
            break;
        }
    }

    if (snapshot.lastUserText && lastUserText !== snapshot.lastUserText) {
        return { rewritten: true, reason: 'last-user-text', beforeCount, afterCount };
    }

    let imageCount = 0;
    for (const message of list) {
        imageCount += countImageParts(message);
    }
    if (imageCount < snapshot.imageCount) {
        return { rewritten: true, reason: 'media-dropped', beforeCount, afterCount };
    }

    return { rewritten: false, reason: 'none', beforeCount, afterCount };
}

/**
 * Applies the pending media to the final transport body. This function is pure
 * with respect to its inputs: it returns a new array and leaves the caller's
 * messages untouched.
 */
export function applyTransportProjection(messages, pending = pendingPayload) {
    const detection = detectMessagesRewrite(pending?.snapshot, messages);
    const parts = Array.isArray(pending?.parts) ? pending.parts.filter(part => isMediaPart(part)) : [];
    const base = {
        changed: false,
        reason: 'no-pending',
        detection,
        mode: '',
        index: -1,
        anchorIndex: -1,
        inserted: 0,
        pendingMedia: parts.length,
        missingMedia: 0,
        messagesBefore: Array.isArray(messages) ? messages.length : 0,
        messagesAfter: Array.isArray(messages) ? messages.length : 0,
    };

    if (!Array.isArray(messages) || messages.length === 0) {
        return { messages, changed: false, report: { ...base, reason: 'no-messages' } };
    }
    if (!pending || parts.length === 0) {
        return { messages, changed: false, report: base };
    }

    const missing = parts.filter(part => !hasMediaPart(messages, part));
    base.missingMedia = missing.length;

    // The preset did not drop the image (or a later layer already restored it).
    if (missing.length === 0) {
        return {
            messages,
            changed: false,
            report: { ...base, reason: 'already-present' },
        };
    }

    const last = messages[messages.length - 1];
    const lastRole = roleOf(last);

    // Do not insert a user message in the middle of an unfinished tool flow.
    // That would turn a valid assistant(tool_calls) -> tool(result) sequence into
    // an invalid one.
    if (lastRole === 'tool' || lastRole === 'function') {
        return {
            messages,
            changed: false,
            report: { ...base, reason: 'tool-flow-skip' },
        };
    }

    const mode = lastRole === 'user' ? 'merge' : 'append';
    const injected = injectMedia(messages, missing, {
        mode,
        anchorText: pending.anchorText,
        anchorPreviousText: pending.anchorPreviousText,
        note: MEDIA_NOTE_TEXT,
    });

    if (!injected.changed) {
        return {
            messages,
            changed: false,
            report: { ...base, reason: injected.report.reason, mode: injected.report.mode },
        };
    }

    return {
        messages: injected.messages,
        changed: true,
        report: {
            ...base,
            changed: true,
            reason: detection.rewritten ? 'rewritten' : 'missing-media',
            mode: injected.report.mode,
            index: injected.report.index,
            anchorIndex: injected.report.anchorIndex,
            inserted: injected.report.inserted,
            messagesAfter: injected.messages.length,
        },
    };
}

export function setPendingTransport(value) {
    const parts = Array.isArray(value?.parts) ? value.parts.filter(part => isMediaPart(part)) : [];
    if (parts.length === 0) {
        pendingPayload = null;
        return null;
    }

    pendingPayload = {
        parts,
        snapshot: value.snapshot || createMessagesSnapshot(value.messages),
        anchorText: value.anchorText,
        anchorPreviousText: value.anchorPreviousText,
        mode: value.mode || 'auto',
        createdAt: Date.now(),
    };
    return pendingPayload;
}

export function getPendingTransport() {
    return pendingPayload;
}

export function hasPendingTransport() {
    return Boolean(pendingPayload && pendingPayload.parts.length > 0);
}

export function clearPendingTransport() {
    pendingPayload = null;
    lastTransportReport = null;
}

export function getLastTransportReport() {
    return lastTransportReport;
}

export function isGenerateRequest(input) {
    let url = '';
    if (typeof input === 'string') {
        url = input;
    } else if (input && typeof input.url === 'string') {
        url = input.url;
    }
    return Boolean(url) && GENERATE_ENDPOINT_RE.test(url);
}

function parseBody(init) {
    if (!init || typeof init.body !== 'string' || init.body.length === 0) {
        return null;
    }
    try {
        const body = JSON.parse(init.body);
        return body && typeof body === 'object' && Array.isArray(body.messages) ? body : null;
    } catch {
        return null;
    }
}

function wrapFetch(target, originalFetch, onReport) {
    const bridge = async function oneForOneFetch(input, init) {
        const pending = pendingPayload;

        if (!pending || !isGenerateRequest(input)) {
            return originalFetch.apply(this, arguments);
        }

        const body = parseBody(init);
        if (!body) {
            // Nothing we can safely edit. Do not consume the pending payload on
            // an unrelated/non-JSON request.
            return originalFetch.apply(this, arguments);
        }

        let nextInit = init;
        let report;
        try {
            const result = applyTransportProjection(body.messages, pending);
            report = result.report;
            if (result.changed) {
                nextInit = { ...init, body: JSON.stringify({ ...body, messages: result.messages }) };
            }
        } catch (error) {
            report = {
                changed: false,
                reason: 'error',
                error: error instanceof Error ? error.message : String(error),
                detection: null,
                messagesBefore: body.messages.length,
                messagesAfter: body.messages.length,
            };
        }

        clearPendingTransport();
        lastTransportReport = { ...report, at: Date.now() };
        if (typeof onReport === 'function') {
            try {
                onReport(lastTransportReport);
            } catch {
                // A reporting callback must never break generation.
            }
        }

        return originalFetch.apply(this, [input, nextInit]);
    };

    bridge[BRIDGE_MARKER] = { original: originalFetch, target };
    return bridge;
}

/**
 * Installs the bridge on `target.fetch` (or the supplied `fetchImpl`).
 *
 * When a known anti-truncation engine is already installed, the bridge asks it
 * to dispose, installs itself on the now-native fetch, then lets the engine
 * install again. That produces `preset -> bridge -> native` even when the
 * preset script loaded first.
 */
export function installFetchBridge(options = {}) {
    const target = options.target || globalThis;
    const onReport = options.onReport;

    if (installedBridge && installedBridge.target === target) {
        return true;
    }

    let currentFetch = options.fetchImpl || target.fetch;
    if (typeof currentFetch !== 'function') {
        return false;
    }

    let engine = options.presetEngine || target.__antiTruncationEngine || null;
    const presetHook = currentFetch[ATE_HOOK_MARKER];
    let ordering = presetHook ? 'outer' : 'inner';

    if (options.rechainPresetEngine !== false && engine && presetHook && engine.isInstalled) {
        try {
            engine.dispose();
            currentFetch = target.fetch;
            ordering = 'rechained';
        } catch {
            ordering = 'outer';
        }
    }

    if (typeof currentFetch !== 'function') {
        return false;
    }

    const bridge = wrapFetch(target, currentFetch, onReport);
    target.fetch = bridge;
    installedBridge = { target, original: currentFetch, bridge, ordering };

    if (ordering === 'rechained' && engine && typeof engine.install === 'function') {
        try {
            engine.enabled = true;
            engine.install(target);
        } catch {
            // The bridge is still installed in the inner position; generation
            // continues even if the preset engine cannot remount.
        }
    }

    return true;
}

export function getTransportInstallInfo() {
    return installedBridge
        ? { installed: true, ordering: installedBridge.ordering }
        : { installed: false, ordering: 'none' };
}

export function uninstallFetchBridge() {
    if (!installedBridge) {
        return false;
    }
    const { target, bridge, original } = installedBridge;
    if (target.fetch === bridge) {
        target.fetch = original;
    }
    installedBridge = null;
    return true;
}
