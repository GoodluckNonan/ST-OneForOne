import test from 'node:test';
import assert from 'node:assert/strict';

import {
    applySettingsReadyToEvent,
    chatMediaStats,
    currentMediaItems,
    currentUserPreviousText,
    currentUserText,
} from '../index.js';

const IMG = (url = 'data:image/png;base64,AAAA') => ({
    type: 'image_url',
    image_url: { url },
});
const TEXT = (text) => ({ type: 'text', text });
const MASK = { type: 'text', text: '\u200B' };
const message = (role, content) => ({ role, content });

const readAsDataUrl = async () => 'data:image/png;base64,AAAA';
const fetchOk = async () => ({
    ok: true,
    blob: async () => ({ size: 4, type: 'image/png' }),
});
const deps = { fetchImpl: fetchOk, readAsDataUrl };

function chatTurn() {
    return [
        { is_user: true, extra: { media: [{ type: 'image', url: 'one' }] } },
        { is_user: false, extra: {} },
        { is_user: true, extra: { media: [{ type: 'image', url: 'two' }] } },
    ];
}

function currentChat(url = 'https://example.com/current.png') {
    return [{ is_user: true, extra: { media: [{ type: 'image', url }] } }];
}

test('projects generate_data.messages without touching the original chat', async () => {
    const chat = chatTurn();
    const generateData = {
        messages: [
            message('user', [TEXT('u1'), IMG('one')]),
            message('assistant', [TEXT('a1')]),
            message('user', [TEXT('u2'), IMG('two')]),
        ],
    };
    const original = generateData.messages;

    const report = await applySettingsReadyToEvent(generateData, { enabled: true }, { chat });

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

test('does not hide the current image when a prompt adds a trailing user message', async () => {
    const chat = chatTurn();
    const generateData = {
        messages: [
            message('user', [TEXT('u1'), IMG('one')]),
            message('assistant', [TEXT('a1')]),
            message('user', [TEXT('u2'), IMG('two')]),
            message('user', [TEXT('post-history instruction')]),
        ],
    };

    const report = await applySettingsReadyToEvent(generateData, { enabled: true }, { chat });

    assert.equal(report.changed, true);
    assert.equal(report.maskedMedia, 1);
    assert.equal(generateData.messages[2].content[1].image_url.url, 'two');
    assert.deepEqual(generateData.messages[0].content, [TEXT('u1'), MASK]);
});

test('accepts a generate_data wrapper too', async () => {
    const chat = chatTurn();
    const eventData = {
        generate_data: {
            messages: [
                message('user', [IMG('one')]),
                message('user', [IMG('two')]),
            ],
        },
    };

    const report = await applySettingsReadyToEvent(eventData, { enabled: true }, { chat });

    assert.equal(report.changed, true);
    assert.equal(eventData.generate_data.messages.length, 2);
    assert.deepEqual(eventData.generate_data.messages[0].content, [MASK]);
    assert.equal(eventData.generate_data.messages[1].content[0].image_url.url, 'two');
});

test('disabled is skipped and keeps generate_data.messages unchanged', async () => {
    const chat = chatTurn();
    const messages = [message('user', [IMG('one')])];
    const generateData = { messages };
    const before = JSON.stringify(generateData);

    const report = await applySettingsReadyToEvent(generateData, { enabled: false }, { chat });

    assert.equal(report.changed, false);
    assert.equal(report.reason, 'disabled');
    assert.equal(generateData.messages, messages);
    assert.equal(JSON.stringify(generateData), before);
});

test('no chat context is a safe no-op rather than hiding the current image', async () => {
    const messages = [message('user', [IMG('one')])];
    const generateData = { messages };

    const report = await applySettingsReadyToEvent(generateData, { enabled: true }, null);

    assert.equal(report.changed, false);
    assert.equal(report.reason, 'no-chat');
    assert.equal(generateData.messages, messages);
});

test('current turn without media masks all historical media', async () => {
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

    const report = await applySettingsReadyToEvent(generateData, { enabled: true }, { chat });

    assert.equal(report.changed, true);
    assert.equal(report.maskedMedia, 1);
    assert.deepEqual(generateData.messages[0].content, [MASK]);
    assert.deepEqual(generateData.messages[2].content, [TEXT('latest without media')]);
});

test('no media anywhere is a no-op that preserves array identity', async () => {
    const chat = [
        { is_user: true, extra: {} },
        { is_user: false, extra: {} },
    ];
    const messages = [
        message('user', [TEXT('u1')]),
        message('assistant', [TEXT('a1')]),
    ];
    const generateData = { messages };

    const report = await applySettingsReadyToEvent(generateData, { enabled: true }, { chat });

    assert.equal(report.changed, false);
    assert.equal(report.reason, 'no-media');
    assert.equal(generateData.messages, messages);
});

test('empty messages is a no-op', async () => {
    const generateData = { messages: [] };
    const report = await applySettingsReadyToEvent(
        generateData,
        { enabled: true },
        { chat: chatTurn() },
    );

    assert.equal(report.changed, false);
    assert.equal(report.reason, 'no-messages');
});

test('missing event data is a safe no-op', async () => {
    const report = await applySettingsReadyToEvent(null, { enabled: true }, { chat: chatTurn() });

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

test('currentMediaItems returns only the latest user attachments', () => {
    const chat = [
        { is_user: true, extra: { media: [{ type: 'image', url: 'old' }] } },
        { is_user: false, extra: {} },
        { is_user: true, extra: { media: [{ type: 'image', url: 'new' }] } },
    ];

    assert.deepEqual(currentMediaItems(chat), [{ type: 'image', url: 'new' }]);
});

test('restore adds current media when a preset dropped it', async () => {
    const chat = currentChat();
    const generateData = {
        messages: [
            message('user', [TEXT('hello')]),
            message('assistant', [TEXT('previous reply')]),
        ],
    };
    const original = generateData.messages;

    const report = await applySettingsReadyToEvent(
        generateData,
        { enabled: true, restore: true, injection: 'merge' },
        { chat },
        deps,
    );

    assert.equal(report.reason, 'restored');
    assert.equal(report.mode, 'merge');
    assert.equal(report.inserted, 1);
    assert.equal(report.media.inlined, 1);
    assert.equal(report.messagesAfter, 2);
    assert.notEqual(generateData.messages, original);
    assert.equal(generateData.messages[0].content.length, 2);
    assert.equal(generateData.messages[0].content[1].image_url.url, 'data:image/png;base64,AAAA');
    assert.equal(original[0].content.length, 1);
});

test('restore reuses the image already inlined in the prompt and does not fetch it again', async () => {
    const chat = currentChat('https://example.com/raw-second-image.png');
    const promptUrl = 'data:image/webp;base64,PROMPT_ALREADY_COMPRESSED';
    const generateData = {
        messages: [
            message('user', [IMG(promptUrl)]),
            message('assistant', [TEXT('previous reply')]),
            message('user', [IMG(promptUrl)]),
        ],
    };
    let fetched = 0;

    const report = await applySettingsReadyToEvent(
        generateData,
        { enabled: true, restore: true, injection: 'merge' },
        { chat },
        {
            fetchImpl: async () => {
                fetched += 1;
                throw new Error('raw media fetch should not run');
            },
        },
    );

    assert.equal(report.reason, 'restored');
    assert.equal(report.media.source, 'prompt');
    assert.equal(report.media.inlined, 1);
    assert.equal(fetched, 0);
    assert.equal(generateData.messages[2].content[1].image_url.url, promptUrl);
});

test('currentUserText substitutes macros before matching the built prompt', () => {
    const chat = [{ is_user: true, mes: '你好，{{user}}。' }];

    assert.equal(currentUserText(chat), '你好，{{user}}。');
    assert.equal(
        currentUserText(chat, text => text.replace('{{user}}', '旅人')),
        '你好，旅人。',
    );
});

test('restore merges into the live user even when preset user prompts trail it', async () => {
    const text = '这是本轮用户正文，应该把图片放回这里';
    const chat = [{
        is_user: true,
        mes: text,
        extra: { media: [{ type: 'image', url: 'https://example.com/live.png' }] },
    }];
    const generateData = {
        messages: [
            message('user', [TEXT(text)]),
            message('assistant', [TEXT('previous reply')]),
            message('user', [TEXT('【ToolCall引导】用户调度')]),
            message('system', [TEXT('tail scaffold')]),
        ],
    };

    const report = await applySettingsReadyToEvent(
        generateData,
        { enabled: true, restore: true, injection: 'auto' },
        { chat },
        deps,
    );

    assert.equal(currentUserText(chat), text);
    assert.equal(report.reason, 'restored');
    assert.equal(report.mode, 'merge');
    assert.equal(report.anchorIndex, 0);
    assert.equal(report.index, 0);
    assert.equal(generateData.messages.length, 4);
    assert.equal(generateData.messages[0].content.length, 2);
    assert.equal(generateData.messages[0].content[1].image_url.url, 'data:image/png;base64,AAAA');
    assert.deepEqual(generateData.messages[2].content, [TEXT('【ToolCall引导】用户调度')]);
    assert.deepEqual(generateData.messages[3].content, [TEXT('tail scaffold')]);
});

test('restore anchors an image-only current turn by the preceding assistant text', async () => {
    const chat = [
        { is_user: false, mes: 'previous reply' },
        {
            is_user: true,
            mes: '',
            extra: { media: [{ type: 'image', url: 'https://example.com/image-only.png' }] },
        },
    ];
    const generateData = {
        messages: [
            message('assistant', [TEXT('previous reply')]),
            message('user', []),
            message('user', [TEXT('【ToolCall引导】用户调度')]),
        ],
    };

    const report = await applySettingsReadyToEvent(
        generateData,
        { enabled: true, restore: true, injection: 'auto' },
        { chat },
        deps,
    );

    assert.equal(currentUserText(chat), '');
    assert.equal(currentUserPreviousText(chat), 'previous reply');
    assert.equal(report.reason, 'restored');
    assert.equal(report.mode, 'merge');
    assert.equal(report.anchorIndex, 1);
    assert.equal(report.index, 1);
    assert.equal(generateData.messages.length, 3);
    assert.deepEqual(generateData.messages[1].content, [
        IMG('data:image/png;base64,AAAA'),
    ]);
    assert.deepEqual(generateData.messages[2].content, [TEXT('【ToolCall引导】用户调度')]);
});

test('restore prefers the live user after the previous assistant over a duplicate preset user', async () => {
    const chat = [
        { is_user: false, mes: 'previous reply' },
        {
            is_user: true,
            mes: '继续',
            extra: { media: [{ type: 'image', url: 'https://example.com/dup.png' }] },
        },
    ];
    const generateData = {
        messages: [
            message('assistant', [TEXT('previous reply')]),
            message('user', [TEXT('继续')]),
            message('user', [TEXT('继续')]),
        ],
    };

    const report = await applySettingsReadyToEvent(
        generateData,
        { enabled: true, restore: true, injection: 'auto' },
        { chat },
        deps,
    );

    assert.equal(report.reason, 'restored');
    assert.equal(report.anchorIndex, 1);
    assert.equal(report.index, 1);
    assert.deepEqual(generateData.messages[1].content, [
        TEXT('继续'),
        IMG('data:image/png;base64,AAAA'),
    ]);
    assert.deepEqual(generateData.messages[2].content, [TEXT('继续')]);
});

test('restore removes stringified media residue and historical images', async () => {
    const chat = currentChat();
    const generateData = {
        messages: [
            message('user', [TEXT('old'), IMG('old')]),
            message('assistant', [TEXT('ok')]),
            message('user', 'latest [object Object],'),
        ],
    };

    const report = await applySettingsReadyToEvent(
        generateData,
        { enabled: true, restore: true, injection: 'merge' },
        { chat },
        deps,
    );

    assert.equal(report.reason, 'restored');
    assert.equal(report.scrubbed, 1);
    assert.equal(report.maskedMedia, 1);
    assert.deepEqual(generateData.messages[0].content, [TEXT('old'), MASK]);
    assert.deepEqual(generateData.messages[2].content, [
        TEXT('latest'),
        IMG('data:image/png;base64,AAAA'),
    ]);
});

test('auto mode inserts before a trailing tool scaffold', async () => {
    const chat = currentChat();
    const generateData = {
        messages: [
            message('system', [TEXT('system')]),
            message('user', [TEXT('hello')]),
            {
                role: 'assistant',
                content: [TEXT('calling')],
                tool_calls: [{ id: 'call_1', type: 'function' }],
            },
            { role: 'tool', tool_call_id: 'call_1', content: [TEXT('result')] },
        ],
    };

    const report = await applySettingsReadyToEvent(
        generateData,
        { enabled: true, restore: true, injection: 'auto' },
        { chat },
        deps,
    );

    assert.equal(report.reason, 'restored');
    assert.equal(report.mode, 'before-tail');
    assert.equal(report.index, 2);
    assert.equal(generateData.messages.length, 5);
    assert.equal(generateData.messages[2].role, 'user');
    assert.equal(generateData.messages[2].content[0].text, '【本轮附件】');
    assert.equal(generateData.messages[2].content[1].type, 'image_url');
    assert.equal(generateData.messages[3].tool_calls[0].id, 'call_1');
    assert.equal(generateData.messages[4].tool_call_id, 'call_1');
});

test('append mode appends a new user message with a note', async () => {
    const chat = currentChat();
    const generateData = {
        messages: [message('user', [TEXT('hello')]), message('assistant', [TEXT('ok')])],
    };

    const report = await applySettingsReadyToEvent(
        generateData,
        { enabled: true, restore: true, injection: 'append' },
        { chat },
        deps,
    );

    assert.equal(report.reason, 'restored');
    assert.equal(report.mode, 'append');
    assert.equal(report.note, true);
    assert.equal(generateData.messages.length, 3);
    assert.equal(generateData.messages[2].role, 'user');
    assert.equal(generateData.messages[2].content[0].text, '【本轮附件】');
});

test('restore is off by default and never invents current media', async () => {
    const chat = currentChat();
    const generateData = {
        messages: [message('user', [TEXT('hello')]), message('assistant', [TEXT('ok')])],
    };

    const report = await applySettingsReadyToEvent(
        generateData,
        { enabled: true },
        { chat },
        deps,
    );

    assert.equal(report.changed, false);
    assert.equal(report.reason, 'no-media');
    assert.equal(generateData.messages.length, 2);
});

test('restore falls back to the original URL when materialization fails', async () => {
    const chat = currentChat('https://example.com/fallback-only.png');
    const generateData = {
        messages: [message('user', [TEXT('hello')])],
    };

    const report = await applySettingsReadyToEvent(
        generateData,
        { enabled: true, restore: true, injection: 'merge' },
        { chat },
        {
            fetchImpl: async () => { throw new Error('network down'); },
            readAsDataUrl,
        },
    );

    assert.equal(report.reason, 'restored');
    assert.equal(report.media.remote, 1);
    assert.equal(report.media.failed, 1);
    assert.equal(generateData.messages[0].content[1].image_url.url, 'https://example.com/fallback-only.png');
});
