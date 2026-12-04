/**
 * ST-OneForOne — pure core
 *
 * Goal: in a chat-completion `messages` array, keep only the media parts that
 * belong to the latest turn and mask the rest.
 *
 * "Mask" means replace a media part with an invisible text part. Nothing is
 * deleted: message count is unchanged, every message object stays in the
 * output, and the caller's input array is never mutated.
 *
 * This module is deliberately free of DOM, SillyTavern, network and storage
 * access. It can be copied into another extension together with its tests.
 *
 * Public API:
 *   hasMediaPayload(part)
 *   isMediaPart(part)
 *   isImagePart(part)
 *   contentPartsOf(message)
 *   countMediaParts(message)
 *   countImageParts(message)
 *   countImages(messages)
 *   roleOf(message)
 *   maskMediaExceptLast(messages, keepLast, options) -> { messages, changed, report }
 */

export const DEFAULT_PRESERVE_ROLES = Object.freeze(['system', 'developer']);

/**
 * Zero-width space. It keeps the content part non-empty for providers that
 * reject empty text parts, while being invisible to the reader/model.
 */
export const MEDIA_MASK_TEXT = '\u200B';

const MEDIA_TYPE_RE = /^(?:input[_-])?(?:image|video|audio)(?:[_-]|$)/i;
const IMAGE_TYPE_RE = /^(?:input[_-])?image(?:[_-]|$)/i;
const GENERIC_MEDIA_TYPE_RE = /^(?:media|input_media|inline_media)$/i;

function roleSet(roles) {
    const source = Array.isArray(roles) ? roles : DEFAULT_PRESERVE_ROLES;
    return new Set(source.map(role => String(role).toLowerCase()));
}

function mediaTypeOf(part) {
    return part && typeof part.type === 'string' ? part.type.trim().toLowerCase() : '';
}

function mimeOf(part) {
    return part?.source?.mime_type
        || part?.source?.mimeType
        || part?.inlineData?.mimeType
        || part?.inline_data?.mime_type
        || part?.mime_type
        || part?.mimeType
        || '';
}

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

    const type = mediaTypeOf(part);

    if (type) {
        if (MEDIA_TYPE_RE.test(type)) {
            return true;
        }
        if (GENERIC_MEDIA_TYPE_RE.test(type)) {
            return hasMediaPayload(part);
        }
        return false;
    }

    return hasMediaPayload(part);
}

/**
 * True when a media part is specifically an image (not video/audio).
 */
export function isImagePart(part) {
    if (!isMediaPart(part)) {
        return false;
    }

    const type = mediaTypeOf(part);
    if (type) {
        if (IMAGE_TYPE_RE.test(type)) {
            return true;
        }
        if (!GENERIC_MEDIA_TYPE_RE.test(type)) {
            return false;
        }
    }

    if (part.image_url || part.imageUrl || part.image) {
        return true;
    }

    return String(mimeOf(part)).toLowerCase().startsWith('image/');
}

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

export function countImageParts(message) {
    const parts = contentPartsOf(message);
    if (!parts) {
        return 0;
    }

    let count = 0;
    for (const part of parts) {
        if (isImagePart(part)) {
            count += 1;
        }
    }
    return count;
}

export function countImages(messages) {
    if (!Array.isArray(messages)) {
        return 0;
    }

    let count = 0;
    for (const message of messages) {
        count += countImageParts(message);
    }
    return count;
}

export function roleOf(message) {
    return message && typeof message.role === 'string' ? message.role.toLowerCase() : '';
}

function createReport(messages) {
    const length = Array.isArray(messages) ? messages.length : 0;

    return {
        changed: false,
        reason: 'no-media',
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

/**
 * Masks every non-preserved media part except the last `keepLast` ones.
 *
 * The adapter passes the number of media attachments in the latest turn. Since
 * current-turn media is the newest media in the prompt, keeping the trailing
 * group works even when a prompt injects a final user/system message after the
 * chat history.
 *
 * - System/developer prompts are preserved and never count toward `keepLast`.
 * - Every masked media part becomes `{ type: 'text', text: '\u200B' }`.
 * - Message count never changes; image-only messages are kept.
 * - When nothing needs masking, the original array is returned by identity and
 *   `changed` is false.
 *
 * @param {Array<object>} messages chat-completion messages
 * @param {number} keepLast number of trailing non-preserved media parts to keep
 * @param {{ preserveRoles?: string[], maskText?: string }} [options]
 * @returns {{ messages: Array<object>, changed: boolean, report: object }}
 */
export function maskMediaExceptLast(messages, keepLast = 0, options = {}) {
    const report = createReport(messages);

    if (!Array.isArray(messages) || messages.length === 0) {
        report.reason = 'no-messages';
        return { messages, changed: false, report };
    }

    const preservedRoles = roleSet(options.preserveRoles);
    const maskText = typeof options.maskText === 'string' ? options.maskText : MEDIA_MASK_TEXT;

    const locations = [];

    for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
        const message = messages[messageIndex];
        const parts = contentPartsOf(message);
        if (!parts) {
            continue;
        }

        const preserved = preservedRoles.has(roleOf(message));

        for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
            const part = parts[partIndex];
            if (!isMediaPart(part)) {
                continue;
            }

            const image = isImagePart(part);
            report.totalMedia += 1;
            if (image) {
                report.totalImages += 1;
            }

            if (preserved) {
                report.preservedMedia += 1;
                if (image) {
                    report.preservedImages += 1;
                }
                continue;
            }

            locations.push({ messageIndex, partIndex, image });
        }
    }

    if (locations.length === 0) {
        report.reason = 'no-media';
        report.keptMedia = report.totalMedia;
        report.keptImages = report.totalImages;
        return { messages, changed: false, report };
    }

    const wanted = Number.isInteger(keepLast) ? keepLast : 0;
    const keepCount = Math.max(0, Math.min(wanted, locations.length));
    const splitAt = locations.length - keepCount;
    const keep = locations.slice(splitAt);
    const mask = locations.slice(0, splitAt);

    report.currentMedia = keep.length;
    report.currentImages = keep.filter(item => item.image).length;
    report.historyMedia = mask.length;
    report.historyImages = mask.filter(item => item.image).length;
    report.keptMedia = report.currentMedia + report.preservedMedia;
    report.keptImages = report.currentImages + report.preservedImages;

    if (mask.length === 0) {
        report.reason = 'no-history-media';
        return { messages, changed: false, report };
    }

    const byMessage = new Map();
    for (const item of mask) {
        if (!byMessage.has(item.messageIndex)) {
            byMessage.set(item.messageIndex, new Set());
        }
        byMessage.get(item.messageIndex).add(item.partIndex);
    }

    const result = messages.slice();

    for (const [messageIndex, partIndexes] of byMessage) {
        const message = messages[messageIndex];
        const parts = contentPartsOf(message);
        const newParts = parts.map((part, partIndex) => (
            partIndexes.has(partIndex) ? { type: 'text', text: maskText } : part
        ));
        result[messageIndex] = { ...message, content: newParts };
    }

    report.changed = true;
    report.reason = 'changed';
    report.maskedMedia = mask.length;
    report.maskedImages = report.historyImages;
    report.messagesAfter = result.length;

    return { messages: result, changed: true, report };
}
