/**
 * ST-OneForOne — media materializer
 *
 * The transport layer used by chat-completion backends (especially Gemini)
 * expects inline data URLs, not remote attachment URLs. This module turns the
 * current turn's `extra.media` entries into image_url parts.
 *
 * It is intentionally separate from core.js: core stays pure and testable,
 * while this file is the only place that touches fetch / FileReader / Blob.
 */

export const MAX_MEDIA_BYTES = 12 * 1024 * 1024;
export const DATA_URL_CACHE_LIMIT = 16;

const dataUrlCache = new Map();

export function clearMediaCache() {
    dataUrlCache.clear();
}

export function mediaUrlOf(item) {
    if (typeof item === 'string') {
        return item;
    }
    if (!item || typeof item !== 'object') {
        return '';
    }
    return item.url || item.src || item.path || item.dataUrl || '';
}

export function isImageMediaItem(item) {
    if (typeof item === 'string') {
        return true;
    }
    const type = typeof item?.type === 'string' ? item.type.toLowerCase() : '';
    return !type || type.startsWith('image');
}

function rememberDataUrl(url, dataUrl) {
    if (dataUrlCache.size >= DATA_URL_CACHE_LIMIT) {
        const oldest = dataUrlCache.keys().next().value;
        dataUrlCache.delete(oldest);
    }
    dataUrlCache.set(url, dataUrl);
}

async function blobToDataUrl(blob, options) {
    if (typeof options.readAsDataUrl === 'function') {
        return options.readAsDataUrl(blob);
    }

    if (typeof FileReader !== 'undefined') {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = () => reject(reader.error || new Error('FileReader failed'));
            reader.readAsDataURL(blob);
        });
    }

    if (typeof Buffer !== 'undefined' && typeof blob.arrayBuffer === 'function') {
        const buffer = Buffer.from(await blob.arrayBuffer());
        const mime = blob.type || 'image/png';
        return `data:${mime};base64,${buffer.toString('base64')}`;
    }

    throw new Error('No data-URL encoder available');
}

/**
 * Fetch one attachment and return a data URL. `data:` URLs pass through.
 * The optional dependencies make this testable without network access.
 *
 * @param {string} url
 * @param {{ fetchImpl?: Function, readAsDataUrl?: Function, maxBytes?: number }} [options]
 * @returns {Promise<string>}
 */
export async function toDataUrl(url, options = {}) {
    if (typeof url !== 'string' || url.length === 0) {
        throw new Error('empty media URL');
    }
    if (/^data:/i.test(url)) {
        return url;
    }
    if (dataUrlCache.has(url)) {
        return dataUrlCache.get(url);
    }

    const fetchImpl = options.fetchImpl || globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
        throw new Error('fetch is not available');
    }

    const response = await fetchImpl(url);
    if (response && response.ok === false) {
        throw new Error(`media fetch failed: ${response.status || 'unknown'}`);
    }

    const blob = await response.blob();
    const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : MAX_MEDIA_BYTES;
    if (blob.size > maxBytes) {
        throw new Error(`media is larger than ${maxBytes} bytes`);
    }

    const dataUrl = await blobToDataUrl(blob, options);
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) {
        throw new Error('media encoder returned a non-data URL');
    }

    rememberDataUrl(url, dataUrl);
    return dataUrl;
}

/**
 * Converts chat `extra.media` items into provider content parts. Only images
 * are handled in this first version; other media are reported as skipped.
 * A fetch failure falls back to the original URL so OpenAI-compatible
 * backends still have a chance to load it.
 *
 * @param {Array<object|string>} items
 * @param {{ fetchImpl?: Function, readAsDataUrl?: Function, maxBytes?: number }} [options]
 * @returns {Promise<{ parts: Array<object>, report: object }>}
 */
export async function mediaItemsToParts(items, options = {}) {
    const report = {
        requested: 0,
        images: 0,
        inlined: 0,
        remote: 0,
        skipped: 0,
        failed: 0,
    };
    const parts = [];
    const seen = new Set();

    if (!Array.isArray(items)) {
        return { parts, report };
    }

    for (const item of items) {
        report.requested += 1;

        if (!isImageMediaItem(item)) {
            report.skipped += 1;
            continue;
        }

        const url = mediaUrlOf(item);
        if (!url) {
            report.skipped += 1;
            continue;
        }
        if (seen.has(url)) {
            report.skipped += 1;
            continue;
        }

        seen.add(url);
        report.images += 1;

        try {
            const dataUrl = await toDataUrl(url, options);
            parts.push({ type: 'image_url', image_url: { url: dataUrl } });
            report.inlined += 1;
        } catch (error) {
            parts.push({ type: 'image_url', image_url: { url } });
            report.remote += 1;
            report.failed += 1;
        }
    }

    return { parts, report };
}
