import test from 'node:test';
import assert from 'node:assert/strict';

import {
    clearMediaCache,
    isImageMediaItem,
    mediaItemsToParts,
    mediaUrlOf,
    toDataUrl,
} from '../media.js';

const readAsDataUrl = async () => 'data:image/png;base64,AAAA';

test('data URLs pass through without fetching', async () => {
    let fetched = false;
    const value = await toDataUrl('data:image/png;base64,AAAA', {
        fetchImpl: async () => { fetched = true; throw new Error('must not fetch'); },
    });

    assert.equal(value, 'data:image/png;base64,AAAA');
    assert.equal(fetched, false);
});

test('fetches a remote image, encodes it and caches the result', async () => {
    clearMediaCache();
    const url = 'https://example.com/a.png';
    const calls = [];

    const dataUrl = await toDataUrl(url, {
        readAsDataUrl,
        fetchImpl: async (input) => {
            calls.push(input);
            return { ok: true, blob: async () => ({ size: 4, type: 'image/png' }) };
        },
    });

    assert.equal(dataUrl, 'data:image/png;base64,AAAA');
    assert.deepEqual(calls, [url]);

    // A cache hit must not call fetch again.
    const again = await toDataUrl(url, {
        readAsDataUrl,
        fetchImpl: async () => { throw new Error('cache miss'); },
    });
    assert.equal(again, dataUrl);
});

test('rejects oversized media and non-ok responses', async () => {
    clearMediaCache();

    await assert.rejects(
        () => toDataUrl('https://example.com/big.png', {
            readAsDataUrl,
            maxBytes: 2,
            fetchImpl: async () => ({ ok: true, blob: async () => ({ size: 3 }) }),
        }),
        /larger than/,
    );

    await assert.rejects(
        () => toDataUrl('https://example.com/missing.png', {
            readAsDataUrl,
            fetchImpl: async () => ({ ok: false, status: 404 }),
        }),
        /404/,
    );
});

test('mediaItemsToParts keeps images, dedupes URLs and reports skipped media', async () => {
    clearMediaCache();

    const result = await mediaItemsToParts([
        { type: 'image', url: 'https://example.com/a.png' },
        { type: 'image', url: 'https://example.com/a.png' },
        { type: 'video', url: 'https://example.com/v.mp4' },
        { type: 'image', url: '' },
        { type: 'image', url: 'data:image/png;base64,BBBB' },
    ], {
        readAsDataUrl,
        fetchImpl: async () => ({ ok: true, blob: async () => ({ size: 4 }) }),
    });

    assert.equal(result.parts.length, 2);
    assert.equal(result.parts[0].type, 'image_url');
    assert.equal(result.parts[1].image_url.url, 'data:image/png;base64,BBBB');
    assert.equal(result.report.requested, 5);
    assert.equal(result.report.images, 2);
    assert.equal(result.report.inlined, 2);
    assert.equal(result.report.skipped, 3);
});

test('mediaItemsToParts falls back to the original URL when fetching fails', async () => {
    clearMediaCache();

    const result = await mediaItemsToParts([
        { type: 'image', url: 'https://example.com/broken.png' },
    ], {
        readAsDataUrl,
        fetchImpl: async () => { throw new Error('network down'); },
    });

    assert.equal(result.parts.length, 1);
    assert.equal(result.parts[0].image_url.url, 'https://example.com/broken.png');
    assert.equal(result.report.remote, 1);
    assert.equal(result.report.failed, 1);
});

test('media helpers accept string items and classify image types', () => {
    assert.equal(mediaUrlOf('https://example.com/a.png'), 'https://example.com/a.png');
    assert.equal(mediaUrlOf({ type: 'image', url: 'u' }), 'u');
    assert.equal(mediaUrlOf(null), '');

    assert.equal(isImageMediaItem('https://example.com/a.png'), true);
    assert.equal(isImageMediaItem({ type: 'image' }), true);
    assert.equal(isImageMediaItem({ type: 'image_url' }), true);
    assert.equal(isImageMediaItem({ type: 'video' }), false);
});
