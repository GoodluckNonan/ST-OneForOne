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
 *   hasToolFlow(messages)
 *   tailScaffoldStart(messages)
 *   lastUserIndex(messages)
 *   messageTextOf(message)
 *   findUserIndexByText(messages, text)
 *   scrubMediaArtifacts(messages, options) -> { messages, changed, report }
 *   injectMedia(messages, parts, options) -> { messages, changed, report }
 *   restoreMedia(messages, currentParts, options) -> { messages, changed, report }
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

/**
 * Human-readable tag used only when a brand-new message has to be created.
 * When media is merged into an existing user message, no tag is added: the
 * preset's own text and token layout must stay untouched.
 */
export const MEDIA_NOTE_TEXT = '【本轮附件】';

export const INJECTION_MODES = Object.freeze(['auto', 'merge', 'before-tail', 'append']);

const ARTIFACT_TEST_RE = /\[\s*object Object\s*\]/i;
const ARTIFACT_RE = /\s*(?:,\s*)*\[\s*object Object\s*\]\s*(?:,\s*)*/gi;
const REPEATED_COMMA_RE = /(?:\s*,\s*){2,}/g;
const EDGE_COMMA_RE = /^\s*,\s*|\s*,\s*$/g;
const DOUBLE_SPACE_RE = /[ \t]{2,}/g;

export function lastUserIndex(messages) {
    if (!Array.isArray(messages)) {
        return -1;
    }

    for (let index = messages.length - 1; index >= 0; index -= 1) {
        if (roleOf(messages[index]) === 'user') {
            return index;
        }
    }
    return -1;
}

/**
 * Extracts the textual part of a chat-completion message. Used only to find
 * the current user turn again after a preset has rebuilt the prompt.
 */
export function messageTextOf(message) {
    if (!message || typeof message !== 'object') {
        return '';
    }
    if (typeof message.content === 'string') {
        return message.content;
    }
    if (!Array.isArray(message.content)) {
        return '';
    }

    return message.content
        .filter(part => part?.type === 'text' && typeof part.text === 'string')
        .map(part => part.text)
        .join('\n');
}

function normalizeMessageText(text) {
    return String(text).replace(/\s+/g, ' ').trim();
}

/**
 * Finds the prompt-side copy of the live current user message.
 *
 * SillyTavern presets often place prompt entries after the `chatHistory`
 * marker. The last `user` in the final request is then a preset instruction,
 * not the message the human just sent. Matching the live `ctx.chat` text is
 * safer than trusting "the last user".
 *
 * Exact normalized matches win. A longer text may also match as a substring
 * when a preset added a prefix/suffix; short texts require an exact match to
 * avoid false positives inside preset prose.
 */
export function findUserIndexByText(messages, text) {
    return findMessageIndexByText(messages, text, 'user');
}

/**
 * Finds the first user message after a known assistant message. This is the
 * fallback for an image-only current user message, which has no text to match
 * but normally follows an assistant reply in the prompt.
 */
export function findUserIndexAfterText(messages, text) {
    const assistantIndex = findMessageIndexByText(messages, text, 'assistant');
    if (assistantIndex < 0) {
        return -1;
    }

    for (let index = assistantIndex + 1; index < messages.length; index += 1) {
        if (roleOf(messages[index]) === 'user') {
            return index;
        }
    }

    return -1;
}

function findMessageIndexByText(messages, text, role) {
    if (!Array.isArray(messages)) {
        return -1;
    }

    const needles = (Array.isArray(text) ? text : [text])
        .map(normalizeMessageText)
        .filter(Boolean);
    if (needles.length === 0) {
        return -1;
    }

    let substringMatch = -1;

    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index];
        if (roleOf(message) !== role) {
            continue;
        }

        const haystack = normalizeMessageText(messageTextOf(message));
        if (!haystack) {
            continue;
        }
        if (needles.some(needle => haystack === needle)) {
            return index;
        }
        if (substringMatch < 0 && needles.some(needle => needle.length >= 8 && haystack.includes(needle))) {
            substringMatch = index;
        }
    }

    return substringMatch;
}

function userTextMatches(messages, index, text) {
    if (index < 0) {
        return false;
    }
    const needles = (Array.isArray(text) ? text : [text])
        .map(normalizeMessageText)
        .filter(Boolean);
    if (needles.length === 0) {
        // An image-only live turn has no text in the prompt copy. Require the
        // candidate to be text-empty too; a preset user prompt with prose is
        // not the live turn.
        return messageTextOf(messages[index]).trim() === '';
    }
    const haystack = normalizeMessageText(messageTextOf(messages[index]));
    return needles.some(needle => haystack === needle
        || (needle.length >= 8 && haystack.includes(needle)));
}

function isToolPart(part) {
    if (!part || typeof part !== 'object') {
        return false;
    }

    const type = mediaTypeOf(part);
    if (type === 'tool_use' || type === 'tool_result'
        || type === 'function_call' || type === 'function_response') {
        return true;
    }

    return Boolean(part.functionCall || part.function_call
        || part.functionResponse || part.function_response);
}

function isScaffoldMessage(message) {
    if (!message || typeof message !== 'object') {
        return false;
    }

    const role = roleOf(message);
    if (role === 'tool' || role === 'function') {
        return true;
    }
    if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
        return true;
    }
    if (message.tool_call_id || message.function_call || message.functionCall) {
        return true;
    }

    return Boolean(contentPartsOf(message)?.some(isToolPart));
}

/**
 * True when the request contains a tool/function call or result. The default
 * auto insertion strategy never inserts a new user message between an
 * assistant tool call and its tool result; merging into the last user message
 * is used instead.
 */
export function hasToolFlow(messages) {
    return Array.isArray(messages) && messages.some(isScaffoldMessage);
}

/**
 * Index of the first message in the trailing tool/function scaffold.
 * Returns messages.length when there is no such tail.
 */
export function tailScaffoldStart(messages) {
    if (!Array.isArray(messages)) {
        return 0;
    }

    let index = messages.length;
    while (index > 0 && isScaffoldMessage(messages[index - 1])) {
        index -= 1;
    }
    return index;
}

function scrubText(text) {
    const original = String(text);
    if (!ARTIFACT_TEST_RE.test(original)) {
        return original;
    }

    let cleaned = original.replace(ARTIFACT_RE, ' ');
    cleaned = cleaned.replace(REPEATED_COMMA_RE, ', ');
    cleaned = cleaned.replace(EDGE_COMMA_RE, '');
    cleaned = cleaned.replace(DOUBLE_SPACE_RE, ' ');
    return cleaned.trim();
}

/**
 * Removes the `[object Object]` residue left when a preset stringifies an
 * image-bearing content array. Only artifact-bearing text is touched; ordinary
 * text is returned by identity.
 */
export function scrubMediaArtifacts(messages, options = {}) {
    const emptyText = typeof options.emptyText === 'string' ? options.emptyText : '';

    if (!Array.isArray(messages)) {
        return { messages, changed: false, report: { changed: false, scrubbed: 0 } };
    }

    let changed = false;
    let scrubbed = 0;

    const result = messages.map(message => {
        if (!message || typeof message !== 'object') {
            return message;
        }

        const content = message.content;

        if (typeof content === 'string') {
            const next = scrubText(content);
            if (next === content) {
                return message;
            }
            changed = true;
            scrubbed += 1;
            return { ...message, content: next || emptyText };
        }

        if (!Array.isArray(content)) {
            return message;
        }

        let localChanged = false;
        const nextParts = content.map(part => {
            if (part?.type !== 'text' || typeof part.text !== 'string') {
                return part;
            }

            const next = scrubText(part.text);
            if (next === part.text) {
                return part;
            }

            localChanged = true;
            scrubbed += 1;
            return { ...part, text: next || MEDIA_MASK_TEXT };
        });

        if (!localChanged) {
            return message;
        }

        changed = true;
        return { ...message, content: nextParts };
    });

    return {
        messages: changed ? result : messages,
        changed,
        report: { changed, scrubbed },
    };
}

function normalizeMode(mode) {
    return INJECTION_MODES.includes(mode) ? mode : 'auto';
}

function pickAutoMode(messages, anchorIndex = -1) {
    if (anchorIndex >= 0) {
        return 'merge';
    }
    const tail = tailScaffoldStart(messages);
    if (tail < messages.length && roleOf(messages[tail]) === 'assistant') {
        return 'before-tail';
    }
    if (lastUserIndex(messages) >= 0) {
        return 'merge';
    }
    return 'append';
}

function userMessage(parts, note) {
    const content = note
        ? [{ type: 'text', text: note }, ...parts]
        : parts.slice();
    return { role: 'user', content };
}

function mergeIntoLastUser(messages, index, parts) {
    const message = messages[index];
    const existing = contentPartsOf(message);

    let content;
    if (existing) {
        content = [...existing, ...parts];
    } else if (typeof message.content === 'string' && message.content.length > 0) {
        content = [{ type: 'text', text: message.content }, ...parts];
    } else {
        content = parts.slice();
    }

    const result = messages.slice();
    result[index] = { ...message, content };
    return result;
}

/**
 * Inserts current-turn media parts into a messages array without deleting or
 * reordering anything.
 *
 * Modes:
 * - `auto`: merge into the last user message; when a trailing assistant
 *   tool-call scaffold exists, insert one user message just before it.
 * - `merge`: always merge into the last user message (or append when absent).
 * - `before-tail`: insert one user message before the trailing tool scaffold.
 * - `append`: append one user message at the end.
 *
 * A note is added only to newly created messages. Merging never adds text.
 */
export function injectMedia(messages, parts, options = {}) {
    const mediaParts = Array.isArray(parts)
        ? parts.filter(part => part && typeof part === 'object')
        : [];

    const length = Array.isArray(messages) ? messages.length : 0;
    const baseReport = {
        changed: false,
        reason: 'no-messages',
        requestedMode: normalizeMode(options.mode),
        mode: normalizeMode(options.mode),
        index: -1,
        anchorIndex: -1,
        inserted: 0,
        note: false,
        messagesBefore: length,
        messagesAfter: length,
    };

    if (!Array.isArray(messages) || messages.length === 0) {
        return { messages, changed: false, report: baseReport };
    }
    if (mediaParts.length === 0) {
        baseReport.reason = 'no-parts';
        return { messages, changed: false, report: baseReport };
    }

    const requestedMode = normalizeMode(options.mode);
    let anchorIndex = -1;
    if (options.anchorPreviousText) {
        const previousAnchor = findUserIndexAfterText(messages, options.anchorPreviousText);
        // The next user after the previous assistant is normally the live user.
        // Verify it carries the live text (or is empty for an image-only turn)
        // so a short assistant reply that also appears in a preset cannot win.
        if (userTextMatches(messages, previousAnchor, options.anchorText)) {
            anchorIndex = previousAnchor;
        }
    }
    if (anchorIndex < 0) {
        anchorIndex = findUserIndexByText(messages, options.anchorText);
    }
    const mode = requestedMode === 'auto'
        ? pickAutoMode(messages, anchorIndex)
        : requestedMode;
    const note = options.note === false
        ? ''
        : (typeof options.note === 'string' ? options.note : MEDIA_NOTE_TEXT);

    let result;
    let index;
    let usedMode = mode;

    if (mode === 'merge') {
        index = anchorIndex >= 0 ? anchorIndex : lastUserIndex(messages);
        if (index >= 0) {
            result = mergeIntoLastUser(messages, index, mediaParts);
        } else {
            index = messages.length;
            usedMode = 'append';
            result = [...messages, userMessage(mediaParts, note)];
        }
    } else if (mode === 'before-tail') {
        index = tailScaffoldStart(messages);
        result = messages.slice();
        result.splice(index, 0, userMessage(mediaParts, note));
    } else {
        index = messages.length;
        result = [...messages, userMessage(mediaParts, note)];
    }

    return {
        messages: result,
        changed: true,
        report: {
            ...baseReport,
            changed: true,
            reason: 'injected',
            mode: usedMode,
            index,
            anchorIndex,
            inserted: mediaParts.length,
            note: Boolean(note) && usedMode !== 'merge',
            messagesAfter: result.length,
        },
    };
}

/**
 * Rebuilds the media layout of an outgoing message list: scrubs stringified
 * media residue, masks every non-system media part, then inserts the
 * current-turn parts with the chosen strategy.
 */
export function restoreMedia(messages, currentParts, options = {}) {
    const length = Array.isArray(messages) ? messages.length : 0;
    const report = {
        changed: false,
        reason: 'no-messages',
        requestedMode: normalizeMode(options.mode),
        mode: normalizeMode(options.mode),
        index: -1,
        anchorIndex: -1,
        inserted: 0,
        scrubbed: 0,
        maskedMedia: 0,
        messagesBefore: length,
        messagesAfter: length,
    };

    if (!Array.isArray(messages) || messages.length === 0) {
        return { messages, changed: false, report };
    }
    if (!Array.isArray(currentParts) || currentParts.length === 0) {
        report.reason = 'no-current-media';
        return { messages, changed: false, report };
    }

    const scrubbed = scrubMediaArtifacts(messages, options);
    const masked = maskMediaExceptLast(scrubbed.messages, 0, options);
    const injected = injectMedia(masked.messages, currentParts, options);

    if (!injected.changed) {
        report.reason = injected.report.reason;
        return { messages, changed: false, report };
    }

    return {
        messages: injected.messages,
        changed: true,
        report: {
            ...report,
            changed: true,
            reason: 'restored',
            mode: injected.report.mode,
            index: injected.report.index,
            anchorIndex: injected.report.anchorIndex,
            inserted: injected.report.inserted,
            note: injected.report.note,
            scrubbed: scrubbed.report.scrubbed,
            maskedMedia: masked.report.maskedMedia,
            messagesAfter: injected.messages.length,
        },
    };
}
