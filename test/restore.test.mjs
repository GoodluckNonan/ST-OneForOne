import test from 'node:test';
import assert from 'node:assert/strict';

import {
    MEDIA_MASK_TEXT,
    MEDIA_NOTE_TEXT,
    findUserIndexByText,
    hasToolFlow,
    injectMedia,
    restoreMedia,
    scrubMediaArtifacts,
    tailScaffoldStart,
} from '../core.js';

const IMG = (url = 'data:image/png;base64,AAAA') => ({
    type: 'image_url',
    image_url: { url },
});
const TEXT = (text) => ({ type: 'text', text });
const MASK = () => ({ type: 'text', text: MEDIA_MASK_TEXT });
const message = (role, content) => ({ role, content });

test('injectMedia merge appends images to the last user and never adds a note', () => {
    const messages = [
        message('system', [TEXT('system')]),
        message('user', [TEXT('hello')]),
        message('assistant', [TEXT('ok')]),
    ];

    const result = injectMedia(messages, [IMG()], { mode: 'merge' });

    assert.equal(result.changed, true);
    assert.equal(result.report.mode, 'merge');
    assert.equal(result.report.note, false);
    assert.equal(result.messages.length, 3);
    assert.deepEqual(result.messages[1].content, [TEXT('hello'), IMG()]);
    assert.equal(result.messages[0], messages[0]);
    assert.equal(result.messages[2], messages[2]);
    assert.deepEqual(messages[1].content, [TEXT('hello')]);
});

test('injectMedia merge converts string content without dropping it', () => {
    const result = injectMedia(
        [message('user', 'keep this text')],
        [IMG('new')],
        { mode: 'merge' },
    );

    assert.deepEqual(result.messages[0].content, [TEXT('keep this text'), IMG('new')]);
});

test('injectMedia before-tail inserts one user before the tool scaffold', () => {
    const messages = [
        message('system', [TEXT('system')]),
        message('user', [TEXT('hello')]),
        {
            role: 'assistant',
            content: [TEXT('call')],
            tool_calls: [{ id: 'call_1', type: 'function' }],
        },
        { role: 'tool', tool_call_id: 'call_1', content: [TEXT('result')] },
    ];

    const result = injectMedia(messages, [IMG()], { mode: 'before-tail' });

    assert.equal(result.changed, true);
    assert.equal(result.report.index, 2);
    assert.equal(result.messages.length, 5);
    assert.equal(result.messages[2].role, 'user');
    assert.deepEqual(result.messages[2].content, [TEXT(MEDIA_NOTE_TEXT), IMG()]);
    assert.equal(result.messages[3], messages[2]);
    assert.equal(result.messages[4], messages[3]);
});

test('injectMedia append creates a final user message with a note', () => {
    const result = injectMedia(
        [message('user', [TEXT('hello')]), message('assistant', [TEXT('ok')])],
        [IMG()],
        { mode: 'append' },
    );

    assert.equal(result.report.mode, 'append');
    assert.equal(result.report.note, true);
    assert.equal(result.messages.length, 3);
    assert.equal(result.messages[2].role, 'user');
    assert.deepEqual(result.messages[2].content, [TEXT(MEDIA_NOTE_TEXT), IMG()]);
});

test('injectMedia auto merges when the tail is not a tool scaffold', () => {
    const result = injectMedia(
        [message('user', [TEXT('hello')])],
        [IMG()],
        { mode: 'auto' },
    );

    assert.equal(result.report.mode, 'merge');
    assert.equal(result.report.note, false);
    assert.deepEqual(result.messages[0].content, [TEXT('hello'), IMG()]);
});

test('injectMedia auto merges into the live user even when preset prompts trail it', () => {
    const messages = [
        message('system', [TEXT('preset')]),
        message('user', [TEXT('这是本轮用户正文，应该把图片放回这里')]),
        message('assistant', [TEXT('ok')]),
        message('user', [TEXT('【ToolCall引导】用户调度')]),
        message('system', [TEXT('tail scaffold')]),
    ];

    const result = injectMedia(messages, [IMG('current')], {
        mode: 'auto',
        anchorText: '这是本轮用户正文，应该把图片放回这里',
    });

    assert.equal(result.report.mode, 'merge');
    assert.equal(result.report.anchorIndex, 1);
    assert.equal(result.report.index, 1);
    assert.deepEqual(result.messages[1].content, [
        TEXT('这是本轮用户正文，应该把图片放回这里'),
        IMG('current'),
    ]);
    assert.equal(result.messages[3], messages[3]);
});

test('findUserIndexByText prefers exact matches and ignores short substring hits', () => {
    const messages = [
        message('user', [TEXT('继续')]),
        message('user', [TEXT('这是预设里的继续指令，不是用户消息')]),
    ];

    assert.equal(findUserIndexByText(messages, '继续'), 0);
    assert.equal(findUserIndexByText(messages, '不存在的正文'), -1);
});

test('injectMedia does not mutate input when there are no parts', () => {
    const messages = [message('user', [TEXT('hello')])];
    const result = injectMedia(messages, [], { mode: 'append' });

    assert.equal(result.changed, false);
    assert.equal(result.messages, messages);
    assert.equal(result.report.reason, 'no-parts');
});

test('restoreMedia scrubs, masks all old media and inserts current media', () => {
    const messages = [
        message('user', [TEXT('old'), IMG('old')]),
        message('assistant', [TEXT('ok')]),
        message('user', 'latest [object Object],'),
    ];
    const original = messages.slice();

    const result = restoreMedia(messages, [IMG('new')], { mode: 'merge' });

    assert.equal(result.changed, true);
    assert.equal(result.report.reason, 'restored');
    assert.equal(result.report.maskedMedia, 1);
    assert.equal(result.report.scrubbed, 1);
    assert.equal(result.report.inserted, 1);
    assert.deepEqual(result.messages[0].content, [TEXT('old'), MASK()]);
    assert.deepEqual(result.messages[2].content, [TEXT('latest'), IMG('new')]);
    assert.equal(result.messages.length, 3);

    // The source array and its message objects are untouched.
    assert.equal(messages.length, 3);
    assert.deepEqual(messages[0].content, [TEXT('old'), IMG('old')]);
    assert.equal(messages[2].content, 'latest [object Object],');
    assert.equal(messages[0], original[0]);
});

test('restoreMedia with no current parts is a no-op', () => {
    const messages = [message('user', [TEXT('hello')])];
    const result = restoreMedia(messages, [], { mode: 'append' });

    assert.equal(result.changed, false);
    assert.equal(result.messages, messages);
    assert.equal(result.report.reason, 'no-current-media');
});

test('scrubMediaArtifacts cleans only artifact-bearing text and preserves plain text', () => {
    const plain = 'plain text, keep it';
    const messages = [
        message('user', plain),
        message('assistant', [TEXT('a'), TEXT('b')]),
        message('user', 'hello [object Object],, world'),
    ];

    const result = scrubMediaArtifacts(messages);

    assert.equal(result.changed, true);
    assert.equal(result.report.scrubbed, 1);
    assert.equal(result.messages[0], messages[0]);
    assert.equal(result.messages[1], messages[1]);
    assert.equal(result.messages[2].content, 'hello world');
});

test('scrubMediaArtifacts leaves a clean array by identity', () => {
    const messages = [message('user', 'clean'), message('assistant', 'clean too')];
    const result = scrubMediaArtifacts(messages);

    assert.equal(result.changed, false);
    assert.equal(result.messages, messages);
});

test('hasToolFlow and tailScaffoldStart recognize tool calls and results', () => {
    const messages = [
        message('user', [TEXT('hello')]),
        {
            role: 'assistant',
            content: [TEXT('call')],
            tool_calls: [{ id: 'call_1', type: 'function' }],
        },
        { role: 'tool', tool_call_id: 'call_1', content: [TEXT('result')] },
    ];

    assert.equal(hasToolFlow(messages), true);
    assert.equal(tailScaffoldStart(messages), 1);
    assert.equal(hasToolFlow([message('user', [TEXT('plain')])]), false);
    assert.equal(tailScaffoldStart([message('user', [TEXT('plain')])]), 1);
});
