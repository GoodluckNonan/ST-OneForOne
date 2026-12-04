import test from 'node:test';
import assert from 'node:assert/strict';

import { init } from '../index.js';

const IMG = (url = 'data:image/png;base64,AAAA') => ({
    type: 'image_url',
    image_url: { url },
});
const TEXT = (text) => ({ type: 'text', text });
const message = (role, content) => ({ role, content });

test('init subscribes to CHAT_COMPLETION_SETTINGS_READY and projects the outgoing copy', async () => {
    const handlers = new Map();
    const chat = [
        { is_user: true, extra: { media: [{ type: 'image', url: 'one' }] } },
        { is_user: false, extra: {} },
        { is_user: true, extra: { media: [{ type: 'image', url: 'two' }] } },
    ];
    const ctx = {
        chat,
        eventTypes: {
            CHAT_COMPLETION_SETTINGS_READY: 'chat-completion-settings-ready',
            CHAT_CHANGED: 'chat-changed',
        },
        eventSource: {
            on(type, handler) {
                handlers.set(type, handler);
            },
        },
        extensionSettings: {},
        saveSettingsDebounced() {},
    };

    globalThis.SillyTavern = {
        getContext: () => ctx,
    };

    assert.equal(await init(ctx), true);
    assert.equal(typeof handlers.get('chat-completion-settings-ready'), 'function');

    const generateData = {
        messages: [
            message('user', [TEXT('u1'), IMG('one')]),
            message('assistant', [TEXT('a1')]),
            message('user', [TEXT('u2'), IMG('two')]),
            message('user', [TEXT('post-history instruction')]),
        ],
    };

    await handlers.get('chat-completion-settings-ready')(generateData);

    assert.notEqual(generateData.messages, chat);
    assert.equal(generateData.messages.length, 4);
    assert.equal(generateData.messages[0].content[1].type, 'text');
    assert.equal(generateData.messages[2].content[1].type, 'image_url');

    // The original chat array is not used as the outgoing messages anymore,
    // but it is still intact.
    assert.equal(chat.length, 3);
    assert.equal(globalThis.__oneForOne.report().stats.currentImages, 1);
    assert.equal(globalThis.__oneForOne.report().stats.totalImages, 2);
});
