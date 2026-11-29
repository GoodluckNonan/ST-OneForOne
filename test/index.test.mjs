import test from 'node:test';
import assert from 'node:assert/strict';

import { applySettingsReadyToEvent } from '../index.js';

const IMG = (url = 'data:image/png;base64,AAAA') => ({
    type: 'image_url',
    image_url: { url },
});
const TEXT = (text) => ({ type: 'text', text });
const MASK = { type: 'text', text: '\u200B' };
const message = (role, content) => ({ role, content });

function sampleChat() {
    return [
        message('user', [TEXT('u1'), IMG('one')]),
        message('assistant', [TEXT('a1')]),
        message('user', [TEXT('u2'), IMG('two')]),
    ];
}

test('projects generate_data.messages without touching the original chat', () => {
    const chat = sampleChat();
    const generateData = { messages: chat };

    const report = applySettingsReadyToEvent(generateData, { enabled: true });

    assert.equal(report.changed, true);
    assert.equal(report.maskedMedia, 1);
    assert.notEqual(generateData.messages, chat);
    assert.equal(generateData.messages.length, 3);
    assert.deepEqual(generateData.messages[0].content, [TEXT('u1'), MASK]);
    assert.equal(generateData.messages[2].content.length, 2);

    // The original array and message objects are never mutated or deleted.
    assert.equal(chat.length, 3);
    assert.equal(chat[0].content.length, 2);
    assert.equal(chat[0].content[1].image_url.url, 'one');
});

test('accepts a generate_data wrapper too', () => {
    const chat = sampleChat();
    const eventData = { generate_data: { messages: chat } };

    const report = applySettingsReadyToEvent(eventData, { enabled: true });

    assert.equal(report.changed, true);
    assert.equal(eventData.generate_data.messages.length, 3);
    assert.equal(chat[0].content.length, 2);
});

test('disabled is skipped and keeps generate_data.messages unchanged', () => {
    const chat = sampleChat();
    const generateData = { messages: chat };
    const before = JSON.stringify(generateData);

    const report = applySettingsReadyToEvent(generateData, { enabled: false });

    assert.equal(report.changed, false);
    assert.equal(report.reason, 'disabled');
    assert.equal(generateData.messages, chat);
    assert.equal(JSON.stringify(generateData), before);
});

test('no media is a no-op that preserves array identity', () => {
    const chat = [
        message('user', [TEXT('u1')]),
        message('assistant', [TEXT('a1')]),
    ];
    const generateData = { messages: chat };

    const report = applySettingsReadyToEvent(generateData, { enabled: true });

    assert.equal(report.changed, false);
    assert.equal(report.reason, 'no-media');
    assert.equal(generateData.messages, chat);
});

test('empty messages is a no-op', () => {
    const generateData = { messages: [] };
    const report = applySettingsReadyToEvent(generateData, { enabled: true });

    assert.equal(report.changed, false);
    assert.equal(report.reason, 'no-messages');
});

test('missing event data is a safe no-op', () => {
    const report = applySettingsReadyToEvent(null, { enabled: true });

    assert.equal(report.changed, false);
    assert.equal(report.reason, 'no-messages');
});
