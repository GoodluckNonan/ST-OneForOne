import test from 'node:test';
import assert from 'node:assert/strict';

import {
    MEDIA_MASK_TEXT,
    countImageParts,
    countImages,
    countMediaParts,
    isImagePart,
    isMediaPart,
    maskMediaExceptLast,
} from '../core.js';

const IMG = (url = 'data:image/png;base64,AAAA') => ({
    type: 'image_url',
    image_url: { url },
});
const TEXT = (text) => ({ type: 'text', text });
const MASK = () => ({ type: 'text', text: MEDIA_MASK_TEXT });
const message = (role, content) => ({ role, content });

test('keeps only the last image and masks earlier ones', () => {
    const messages = [
        message('user', [TEXT('u1'), IMG('one')]),
        message('assistant', [TEXT('a1')]),
        message('user', [TEXT('u2'), IMG('two')]),
        message('assistant', [TEXT('a2')]),
        message('user', [TEXT('u3'), IMG('three')]),
    ];

    const result = maskMediaExceptLast(messages, 1);

    assert.equal(result.changed, true);
    assert.equal(result.report.totalImages, 3);
    assert.equal(result.report.currentImages, 1);
    assert.equal(result.report.historyImages, 2);
    assert.equal(result.report.maskedMedia, 2);
    assert.equal(result.report.keptMedia, 1);
    assert.equal(result.report.messagesBefore, 5);
    assert.equal(result.report.messagesAfter, 5);
    assert.equal(result.messages.length, 5);
    assert.deepEqual(result.messages[0].content, [TEXT('u1'), MASK()]);
    assert.deepEqual(result.messages[2].content, [TEXT('u2'), MASK()]);
    assert.deepEqual(result.messages[4].content, [TEXT('u3'), IMG('three')]);
    assert.equal(result.messages[4], messages[4]);

    // The input array and every input message remain untouched.
    assert.equal(messages.length, 5);
    assert.equal(messages[0].content.length, 2);
    assert.equal(messages[0].content[1].image_url.url, 'one');
});

test('keepLast 0 masks all historical media', () => {
    const messages = [
        message('user', [TEXT('u1'), IMG('one')]),
        message('assistant', [TEXT('a1')]),
        message('user', [TEXT('u2'), IMG('two')]),
        message('assistant', [TEXT('a2')]),
        message('user', [TEXT('latest without media')]),
    ];

    const result = maskMediaExceptLast(messages, 0);

    assert.equal(result.changed, true);
    assert.equal(result.report.maskedMedia, 2);
    assert.equal(result.report.currentMedia, 0);
    assert.equal(result.report.keptMedia, 0);
    assert.equal(result.messages.length, 5);
    assert.equal(result.messages[4], messages[4]);
    assert.deepEqual(result.messages[4].content, [TEXT('latest without media')]);
});

test('no media anywhere is a complete no-op', () => {
    const messages = [
        message('user', 'hello'),
        message('assistant', 'hi'),
        message('user', [TEXT('plain text part')]),
    ];

    const result = maskMediaExceptLast(messages, 1);

    assert.equal(result.changed, false);
    assert.equal(result.messages, messages);
    assert.equal(result.report.reason, 'no-media');
    assert.equal(result.report.maskedMedia, 0);
});

test('only current-turn media is a no-op', () => {
    const messages = [
        message('user', [TEXT('u1')]),
        message('assistant', [TEXT('a1')]),
        message('user', [TEXT('u2'), IMG('only')]),
    ];

    const result = maskMediaExceptLast(messages, 1);

    assert.equal(result.changed, false);
    assert.equal(result.messages, messages);
    assert.equal(result.report.reason, 'no-history-media');
    assert.equal(result.report.keptMedia, 1);
});

test('keeps an image-only historical message instead of dropping it', () => {
    const messages = [
        message('user', [IMG('old')]),
        message('assistant', [TEXT('a')]),
        message('user', [TEXT('now')]),
    ];

    const result = maskMediaExceptLast(messages, 0);

    assert.equal(result.changed, true);
    assert.equal(result.report.maskedMedia, 1);
    assert.equal(result.messages.length, 3);
    assert.equal(result.messages[0].role, 'user');
    assert.deepEqual(result.messages[0].content, [MASK()]);
});

test('keeps tool flow intact and only masks its media', () => {
    const assistantTool = {
        role: 'assistant',
        content: [TEXT('calling')],
        tool_calls: [{
            id: 'call_1',
            type: 'function',
            function: { name: 'look', arguments: '{}' },
        }],
    };
    const tool = {
        role: 'tool',
        tool_call_id: 'call_1',
        content: [IMG('tool-image')],
    };
    const messages = [
        message('user', [IMG('old')]),
        assistantTool,
        tool,
        message('user', [TEXT('now')]),
    ];

    const result = maskMediaExceptLast(messages, 0);

    assert.equal(result.changed, true);
    assert.equal(result.report.maskedMedia, 2);
    assert.equal(result.messages.length, 4);
    assert.deepEqual(result.messages[0].content, [MASK()]);
    assert.deepEqual(result.messages[1].content, [TEXT('calling')]);
    assert.deepEqual(result.messages[2].content, [MASK()]);
    assert.equal(result.messages[2].tool_call_id, 'call_1');
    assert.equal(result.messages[3], messages[3]);
});

test('an assistant tool-call message keeps its image slot as text', () => {
    const assistant = {
        role: 'assistant',
        content: [IMG('old')],
        tool_calls: [{ id: 'call_1', type: 'function' }],
    };
    const messages = [assistant, message('user', [TEXT('now')])];

    const result = maskMediaExceptLast(messages, 0);

    assert.equal(result.changed, true);
    assert.deepEqual(result.messages[0].content, [MASK()]);
    assert.deepEqual(result.messages[0].tool_calls, [{ id: 'call_1', type: 'function' }]);
    assert.equal(messages[0].content.length, 1);
});

test('recognizes provider-specific media shapes and keeps file parts', () => {
    const filePart = {
        type: 'file',
        file: { filename: 'note.pdf', file_data: 'data:application/pdf;base64,AAAA' },
    };
    const messages = [
        message('user', [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
            filePart,
            TEXT('look'),
        ]),
        message('assistant', [TEXT('ok')]),
        message('user', [
            { type: 'input_image', image_url: 'https://example.com/new.png' },
            { type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } },
        ]),
    ];

    const result = maskMediaExceptLast(messages, 2);

    assert.equal(result.changed, true);
    assert.equal(result.report.maskedMedia, 1);
    assert.equal(result.report.keptMedia, 2);
    assert.deepEqual(result.messages[0].content, [MASK(), filePart, TEXT('look')]);
});

test('media detection covers common part types', () => {
    assert.equal(isMediaPart(IMG()), true);
    assert.equal(isMediaPart({ type: 'image', source: { data: 'x' } }), true);
    assert.equal(isMediaPart({ type: 'input_image', image_url: 'x' }), true);
    assert.equal(isMediaPart({ type: 'video_url', video_url: { url: 'x' } }), true);
    assert.equal(isMediaPart({ type: 'audio', audio: 'x' }), true);
    assert.equal(isMediaPart({ type: 'input_audio', input_audio: { data: 'x' } }), true);
    assert.equal(isMediaPart({ type: 'media', url: 'x' }), true);
    assert.equal(isMediaPart({ type: 'media' }), false);
    assert.equal(isMediaPart(TEXT('x')), false);
    assert.equal(isMediaPart({ type: 'file', file: { filename: 'x' } }), false);
    assert.equal(isMediaPart(null), false);

    assert.equal(isImagePart(IMG()), true);
    assert.equal(isImagePart({ type: 'image', source: { media_type: 'image/png', data: 'x' } }), true);
    assert.equal(isImagePart({ type: 'input_image', image_url: 'x' }), true);
    assert.equal(isImagePart({ type: 'video_url', video_url: { url: 'x' } }), false);
    assert.equal(isImagePart({ type: 'input_audio', input_audio: { data: 'x' } }), false);
});

test('counts images separately from other media', () => {
    const messages = [
        message('user', [TEXT('u'), IMG(), { type: 'video_url', video_url: { url: 'v' } }]),
        message('assistant', [{ type: 'input_audio', input_audio: { data: 'a' } }]),
    ];

    assert.equal(countMediaParts(messages[0]), 2);
    assert.equal(countImageParts(messages[0]), 1);
    assert.equal(countImages(messages), 1);
});

test('preserves media that belongs to a system prompt', () => {
    const systemImage = IMG('system-image');
    const messages = [
        message('system', [TEXT('system'), systemImage]),
        message('user', [TEXT('u1'), IMG('old')]),
        message('assistant', [TEXT('a1')]),
        message('user', [TEXT('now')]),
    ];

    const result = maskMediaExceptLast(messages, 0);

    assert.equal(result.changed, true);
    assert.equal(result.report.maskedMedia, 1);
    assert.equal(result.report.preservedMedia, 1);
    assert.equal(result.report.totalImages, 2);
    assert.equal(result.report.keptImages, 1);
    assert.deepEqual(result.messages[0].content, [TEXT('system'), systemImage]);
    assert.equal(result.messages[0], messages[0]);
});

test('system-only historical media is a no-op', () => {
    const messages = [
        message('system', [TEXT('system'), IMG('system-image')]),
        message('user', [TEXT('now')]),
    ];

    const result = maskMediaExceptLast(messages, 0);

    assert.equal(result.changed, false);
    assert.equal(result.messages, messages);
    assert.equal(result.report.reason, 'no-media');
    assert.equal(result.report.preservedMedia, 1);
});

test('keepLast larger than the media count is a no-op', () => {
    const messages = [
        message('user', [TEXT('u1'), IMG('one')]),
        message('assistant', [TEXT('a1')]),
        message('user', [TEXT('u2'), IMG('two')]),
    ];

    const result = maskMediaExceptLast(messages, 99);

    assert.equal(result.changed, false);
    assert.equal(result.messages, messages);
    assert.equal(result.report.reason, 'no-history-media');
    assert.equal(result.report.currentMedia, 2);
});

test('keeps the last two media parts and masks the rest', () => {
    const messages = [
        message('user', [IMG('one')]),
        message('assistant', [TEXT('a')]),
        message('user', [IMG('two'), IMG('three')]),
    ];

    const result = maskMediaExceptLast(messages, 2);

    assert.equal(result.changed, true);
    assert.equal(result.report.maskedMedia, 1);
    assert.deepEqual(result.messages[0].content, [MASK()]);
    assert.deepEqual(result.messages[2].content, [IMG('two'), IMG('three')]);
});

test('supports a custom mask text', () => {
    const messages = [message('user', [IMG('one')]), message('user', [TEXT('now')])];
    const result = maskMediaExceptLast(messages, 0, { maskText: '[old image]' });

    assert.equal(result.changed, true);
    assert.deepEqual(result.messages[0].content, [TEXT('[old image]')]);
});

test('empty input is a no-op', () => {
    const messages = [];
    const result = maskMediaExceptLast(messages, 1);

    assert.equal(result.changed, false);
    assert.equal(result.messages, messages);
    assert.equal(result.report.reason, 'no-messages');
});
