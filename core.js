/**
 * ST-OneForOne — pure core
 *
 * Goal: in a chat-completion `messages` array, keep the media (image / video /
 * audio) that belongs to the latest turn and mask the media of earlier turns.
 *
 * "Mask" means replace a historical media part with an invisible text part.
 * Nothing is deleted: message count is unchanged, every message object stays
 * in the output, and the caller's input array is never mutated.
 *
 * This module is deliberately free of DOM, SillyTavern, network and storage
 * access. It can be copied into another extension together with its tests.
 *
 * Public API:
 *   isMediaPart(part)
 *   contentPartsOf(message)
 *   countMediaParts(message)
 *   findCurrentTurnStart(messages, options)
 *   summarizeMedia(messages, anchorIndex)
 *   maskHistoricalMedia(messages, options) -> { messages, changed, report }
 */

export const DEFAULT_ANCHOR_ROLE = 'user';

/**
 * System/control prompts are not chat turns. A quiet prompt, for example, can
 * carry its own image, and masking that image would break the request. These
 * roles are therefore left untouched by default.
 */
export const DEFAULT_PRESERVE_ROLES = Object.freeze(['system', 'developer']);

/**
 * Zero-width space. It keeps the content part non-empty for providers that
 * reject empty text parts, while being invisible to the reader/model.
 */
export const MEDIA_MASK_TEXT = '\u200B';

function roleSet(roles) {
    const source = Array.isArray(roles) ? roles : DEFAULT_PRESERVE_ROLES;
    return new Set(source.map(role => String(role).toLowerCase()));
}

/**
 * Matches image_url, image, input_image, video_url, input_video, audio,
 * input_audio, image_base64, ... but deliberately not `text`, `file` or
 * `document`.
 */
const MEDIA_TYPE_RE = /^(?:input[_-])?(?:image|video|audio)(?:[_-]|$)/i;
const GENERIC_MEDIA_TYPE_RE = /^(?:media|input_media|inline_media)$/i;

/**
 * Some providers send media as an untyped object, or use a generic type such
 * as `media`. In those cases require an actual payload before treating it as
 * an image/video/audio part.
 */
export function hasMediaPayload(part) {
    if (!part || typeof part !== 'object') {
        return false;
    }

    if (part.inlineData || part.inline_data) {
        return true;
    }
    if (part.image_url || part.imageUrl || part.image) {
        return true;
    }
    if (part.video_url || part.videoUrl || part.video) {
        return true;
    }
    if (part.audio_url || part.audioUrl || part.audio) {
        return true;
    }
    if (part.input_audio || part.inputAudio) {
        return true;
    }
    if (part.source && typeof part.source === 'object') {
        if (part.source.data || part.source.url || part.source.base64) {
            return true;
        }
    }
    if (part.url || part.uri) {
        return true;
    }
    if (part.data && (part.mime_type || part.mimeType || part.media_type || part.mediaType)) {
        return true;
    }

    return false;
}

/**
 * True when a content part is an image, video or audio attachment.
 * Text, file and document parts are never considered media by this function.
 */
export function isMediaPart(part) {
    if (!part || typeof part !== 'object') {
        return false;
    }

    const type = typeof part.type === 'string' ? part.type.trim().toLowerCase() : '';

    if (type) {
        if (MEDIA_TYPE_RE.test(type)) {
            return true;
        }
        if (GENERIC_MEDIA_TYPE_RE.test(type)) {
            return hasMediaPayload(part);
        }
        return false;
    }

    // A part without a type is only media if it carries a recognizable payload.
    return hasMediaPayload(part);
}

/**
 * Returns the content array of a chat-completion message, or null when the
 * content is a plain string (the normal text-only case).
 */
export function contentPartsOf(message) {
    return message && Array.isArray(message.content) ? message.content : null;
}

export function countMediaParts(message) {
    const parts = contentPartsOf(message);
    if (!parts) {
        return 0;
    }

    let count = 0;
    for (const part of parts) {
        if (isMediaPart(part)) {
            count += 1;
        }
    }
    return count;
}

export function roleOf(message) {
    return message && typeof message.role === 'string' ? message.role.toLowerCase() : '';
}

/**
 * Finds the start of the latest turn: the last message with the anchor role
 * (normally `user`). Returns -1 when there is no such message.
 */
export function findCurrentTurnStart(messages, options = {}) {
    if (!Array.isArray(messages)) {
        return -1;
    }

    const anchorRole = String(options.anchorRole || DEFAULT_ANCHOR_ROLE).toLowerCase();

    for (let index = messages.length - 1; index >= 0; index -= 1) {
        if (roleOf(messages[index]) === anchorRole) {
            return index;
        }
    }

    return -1;
}

/**
 * Counts media before and at/after the anchor.
 * With anchorIndex < 0, all media is counted as total only.
 */
export function summarizeMedia(messages, anchorIndex, options = {}) {
    const summary = { total: 0, current: 0, history: 0, preserved: 0 };

    if (!Array.isArray(messages)) {
        return summary;
    }

    const hasAnchor = Number.isInteger(anchorIndex) && anchorIndex >= 0;
    const preservedRoles = roleSet(options.preserveRoles);

    for (let index = 0; index < messages.length; index += 1) {
        const count = countMediaParts(messages[index]);
        summary.total += count;

        if (hasAnchor) {
            if (index >= anchorIndex) {
                summary.current += count;
            } else if (preservedRoles.has(roleOf(messages[index]))) {
                summary.preserved += count;
            } else {
                summary.history += count;
            }
        }
    }

    return summary;
}

function createReport(messages) {
    const length = Array.isArray(messages) ? messages.length : 0;

    return {
        changed: false,
        reason: 'no-media',
        anchorIndex: -1,
        anchorRole: '',
        messagesBefore: length,
        messagesAfter: length,
        totalMedia: 0,
        currentMedia: 0,
        historyMedia: 0,
        preservedMedia: 0,
        maskedMedia: 0,
        keptMedia: 0,
    };
}

function unchanged(messages, report, reason) {
    return {
        messages,
        changed: false,
        report: {
            ...report,
            changed: false,
            reason,
            messagesBefore: Array.isArray(messages) ? messages.length : 0,
            messagesAfter: Array.isArray(messages) ? messages.length : 0,
            maskedMedia: 0,
            keptMedia: report.totalMedia,
        },
    };
}

/**
 * Masks media parts from all messages before the latest anchor message.
 *
 * - The latest user message and everything after it are returned untouched.
 * - System/developer prompts are not turns and are preserved by default.
 * - Every historical media part is replaced by `{ type: 'text', text: '\u200B' }`.
 *   Non-media parts (text, files, ...) are preserved in their original order.
 * - Message count never changes. Image-only messages are kept as messages
 *   containing the invisible placeholder, not dropped.
 * - When nothing needs masking, the original array is returned by identity and
 *   `changed` is false.
 *
 * @param {Array<object>} messages chat-completion messages
 * @param {{ anchorRole?: string, anchorIndex?: number, preserveRoles?: string[], maskText?: string }} [options]
 * @returns {{ messages: Array<object>, changed: boolean, report: object }}
 */
export function maskHistoricalMedia(messages, options = {}) {
    const report = createReport(messages);

    if (!Array.isArray(messages) || messages.length === 0) {
        report.reason = 'no-messages';
        return { messages, changed: false, report };
    }

    const anchorIndex = Number.isInteger(options.anchorIndex)
        ? options.anchorIndex
        : findCurrentTurnStart(messages, options);
    const preservedRoles = roleSet(options.preserveRoles);
    const maskText = typeof options.maskText === 'string' ? options.maskText : MEDIA_MASK_TEXT;

    report.anchorIndex = anchorIndex;

    if (anchorIndex < 0 || anchorIndex >= messages.length) {
        const summary = summarizeMedia(messages, -1);
        report.totalMedia = summary.total;
        report.currentMedia = summary.total;
        report.keptMedia = summary.total;
        report.reason = summary.total > 0 ? 'no-anchor' : 'no-media';
        return { messages, changed: false, report };
    }

    report.anchorRole = roleOf(messages[anchorIndex]);

    const summary = summarizeMedia(messages, anchorIndex, { preserveRoles: [...preservedRoles] });
    report.totalMedia = summary.total;
    report.currentMedia = summary.current;
    report.historyMedia = summary.history;
    report.preservedMedia = summary.preserved;
    report.keptMedia = summary.current + summary.preserved;

    if (summary.total === 0) {
        report.reason = 'no-media';
        return unchanged(messages, report, 'no-media');
    }

    if (summary.history === 0) {
        report.reason = 'no-history-media';
        return unchanged(messages, report, 'no-history-media');
    }

    // Copy the array, but reuse every message that does not need a change.
    const result = messages.slice();
    let masked = 0;

    for (let index = 0; index < anchorIndex; index += 1) {
        const message = messages[index];

        // System/control prompts are not historical chat turns.
        if (preservedRoles.has(roleOf(message))) {
            continue;
        }

        const parts = contentPartsOf(message);
        if (!parts || parts.length === 0) {
            continue;
        }

        let maskedInMessage = 0;
        const newParts = parts.map((part) => {
            if (!isMediaPart(part)) {
                return part;
            }
            maskedInMessage += 1;
            return { type: 'text', text: maskText };
        });

        if (maskedInMessage === 0) {
            continue;
        }

        masked += maskedInMessage;
        result[index] = { ...message, content: newParts };
    }

    if (masked === 0) {
        report.reason = 'no-history-media';
        return unchanged(messages, report, 'no-history-media');
    }

    report.changed = true;
    report.reason = 'changed';
    report.maskedMedia = masked;
    report.messagesAfter = result.length;

    return { messages: result, changed: true, report };
}
