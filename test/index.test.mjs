import test from 'node:test';
import assert from 'node:assert/strict';

import { applySettingsReadyToEvent, chatMediaStats } from '../index.js';

const IMG = (url = 'data:image/png;base64,AAAA') => ({
    type: 'image_url',
    image_url: { url },
});
const TEXT = (text) => ({ type: 'text', text });
const MASK = { type: 'text', text: '\u200B' };
const message = (role, content) => ({ role, content });

function chatTurn() {
    return [
        { is_user: true, extra: { media: [{ type: 'image', url: 'one' }] } },
        { is_user: false, extra: {} },
        { is_user: true, extra: { media: [{ type: 'image', url: 'two' }] } },
    ];
}

test('projects generate_data.messages without touching the original chat', () => {
    const chat = chatTurn();
    const generateData = {
        messages: [
            message('user', [TEXT('u1'), IMG('one')]),
            message('assistant', [TEXT('a1')]),
            message('user', [TEXT('u2'), IMG('two')]),
        ],
    };
    const original = generateData.messages;

    const report = applySettingsReadyToEvent(generateData, { enabled: true }, { chat });

    assert.equal(report.changed, true);
    assert.equal(report.maskedMedia, 1);
    assert.equal(report.currentImages, 1);
    assert.notEqual(generateData.messages, original);
    assert.equal(generateData.messages.length, 3);
    assert.deepEqual(generateData.messages[0].content, [TEXT('u1'), MASK]);
    assert.equal(generateData.messages[2].content.length, 2);
    assert.equal(generateData.messages[2].content[1].image_url.url, 'two');

    // The original array and message objects are never mutated or deleted.
    assert.equal(original.length, 3);
    assert.equal(original[0].content.length, 2);
    assert.equal(original[0].content[1].image_url.url, 'one');
});

test('does not hide the current image when a prompt adds a trailing user message', () => {
    const chat = chatTurn();
    const generateData = {
        messages: [
            message('user', [TEXT('u1'), IMG('one')]),
            message('assistant', [TEXT('a1')]),
            message('user', [TEXT('u2'), IMG('two')]),
            message('user', [TEXT('post-history instruction')]),
        ],
    };

    const report = applySettingsReadyToEvent(generateData, { enabled: true }, { chat });

    assert.equal(report.changed, true);
    assert.equal(report.maskedMedia, 1);
    assert.equal(generateData.messages[2].content[1].image_url.url, 'two');
    assert.deepEqual(generateData.messages[0].content, [TEXT('u1'), MASK]);
});

test('accepts a generate_data wrapper too', () => {
    const chat = chatTurn();
    const eventData = {
        generate_data: {
            messages: [
                message('user', [IMG('one')]),
                message('user', [IMG('two')]),
            ],
        },
    };

    const report = applySettingsReadyToEvent(eventData, { enabled: true }, { chat });

    assert.equal(report.changed, true);
    assert.equal(eventData.generate_data.messages.length, 2);
    assert.deepEqual(eventData.generate_data.messages[0].content, [MASK]);
    assert.equal(eventData.generate_data.messages[1].content[0].image_url.url, 'two');
});

test('disabled is skipped and keeps generate_data.messages unchanged', () => {
    const chat = chatTurn();
    const messages = [message('user', [IMG('one')])];
    const generateData = { messages };
    const before = JSON.stringify(generateData);

    const report = applySettingsReadyToEvent(generateData, { enabled: false }, { chat });

    assert.equal(report.changed, false);
    assert.equal(report.reason, 'disabled');
    assert.equal(generateData.messages, messages);
    assert.equal(JSON.stringify(generateData), before);
});

test('no chat context is a safe no-op rather than hiding the current image', () => {
    const chat = [message('user', [IMG('one')])];
    const generateData = { messages: chat };

    const report = applySettingsReadyToEvent(generateData, { enabled: true }, null);

    assert.equal(report.changed, false);
    assert.equal(report.reason, 'no-chat');
    assert.equal(generateData.messages, chat);
});

test('current turn without media masks all historical media', () => {
    const chat = [
        { is_user: true, extra: { media: [{ type: 'image', url: 'one' }] } },
        { is_user: false, extra: {} },
        { is_user: true, extra: {} },
    ];
    const generateData = {
        messages: [
            message('user', [IMG('one')]),
            message('assistant', [TEXT('a')]),
            message('user', [TEXT('latest without media')]),
        ],
    };

    const report = applySettingsReadyToEvent(generateData, { enabled: true }, { chat });

    assert.equal(report.changed, true);
    assert.equal(report.maskedMedia, 1);
    assert.deepEqual(generateData.messages[0].content, [MASK]);
    assert.deepEqual(generateData.messages[2].content, [TEXT('latest without media')]);
});

test('no media anywhere is a no-op that preserves array identity', () => {
    const chat = [
        { is_user: true, extra: {} },
        { is_user: false, extra: {} },
    ];
    const messages = [
        message('user', [TEXT('u1')]),
        message('assistant', [TEXT('a1')]),
    ];
    const generateData = { messages };

    const report = applySettingsReadyToEvent(generateData, { enabled: true }, { chat });

    assert.equal(report.changed, false);
    assert.equal(report.reason, 'no-media');
    assert.equal(generateData.messages, messages);
});

test('empty messages is a no-op', () => {
    const generateData = { messages: [] };
    const report = applySettingsReadyToEvent(generateData, { enabled: true }, { chat: chatTurn() });

    assert.equal(report.changed, false);
    assert.equal(report.reason, 'no-messages');
});

test('missing event data is a safe no-op', () => {
    const report = applySettingsReadyToEvent(null, { enabled: true }, { chat: chatTurn() });

    assert.equal(report.changed, false);
    assert.equal(report.reason, 'no-messages');
});

test('chatMediaStats counts the latest user images and the whole chat', () => {
    const chat = [
        { is_user: true, extra: { media: [{ type: 'image', url: 'old' }] } },
        { is_user: false, extra: {} },
        { is_user: true, extra: { media: [{ type: 'image', url: 'new' }] } },
        { is_user: false, extra: { media: [{ type: 'image', url: 'generated' }] } },
    ];

    assert.deepEqual(chatMediaStats(chat), {
        available: true,
        hasUser: true,
        total: 3,
        totalImages: 3,
        current: 1,
        currentImages: 1,
    });
});
