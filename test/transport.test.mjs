import test from 'node:test';
import assert from 'node:assert/strict';

import {
    applyTransportProjection,
    clearPendingTransport,
    createMessagesSnapshot,
    detectMessagesRewrite,
    getLastTransportReport,
    getPendingTransport,
    getTransportInstallInfo,
    installFetchBridge,
    isGenerateRequest,
    mediaPartSignature,
    setPendingTransport,
    uninstallFetchBridge,
} from '../transport.js';
import { applySettingsReadyToEvent } from '../index.js';

const IMG = (url = 'data:image/png;base64,AAAA') => ({
    type: 'image_url',
    image_url: { url },
});
const TEXT = (text) => ({ type: 'text', text });
const message = (role, content) => ({ role, content });

const readAsDataUrl = async () => 'data:image/png;base64,AAAA';
const fetchOk = async () => ({
    ok: true,
    blob: async () => ({ size: 4, type: 'image/png' }),
});
const deps = { fetchImpl: fetchOk, readAsDataUrl };

test.afterEach(() => {
    clearPendingTransport();
    uninstallFetchBridge();
});

test('detects a whole-messages replacement by count and role sequence', () => {
    const before = [
        message('user', [TEXT('hello'), IMG('one')]),
        message('assistant', [TEXT('hi')]),
        message('user', [TEXT('second')]),
    ];
    const snapshot = createMessagesSnapshot(before);

    const byCount = detectMessagesRewrite(snapshot, [
        message('system', [TEXT('router')]),
        message('user', [TEXT('directive')]),
    ]);
    assert.equal(byCount.rewritten, true);
    assert.equal(byCount.reason, 'message-count');

    const byRole = detectMessagesRewrite(snapshot, [
        message('user', [TEXT('hello'), IMG('one')]),
        message('assistant', [TEXT('hi')]),
        message('system', [TEXT('second')]),
    ]);
    assert.equal(byRole.rewritten, true);
    assert.equal(byRole.reason, 'role-sequence');

    assert.equal(detectMessagesRewrite(snapshot, before).rewritten, false);
});

test('detects a same-shape rewrite by a changed last-user text', () => {
    const before = [message('user', [TEXT('hello')]), message('assistant', [TEXT('hi')])];
    const snapshot = createMessagesSnapshot(before);
    const after = [message('user', [TEXT('directive')]), message('assistant', [TEXT('hi')])];

    const detection = detectMessagesRewrite(snapshot, after);
    assert.equal(detection.rewritten, true);
    assert.equal(detection.reason, 'last-user-text');
});

test('detects a rewrite that keeps the count and text but drops the image', () => {
    const before = [message('user', [TEXT('hello'), IMG('one')])];
    const snapshot = createMessagesSnapshot(before);
    const after = [message('user', [TEXT('hello')])];

    const detection = detectMessagesRewrite(snapshot, after);
    assert.equal(detection.rewritten, true);
    assert.equal(detection.reason, 'media-dropped');
});

test('merges pending media into the final user after a whole-messages rewrite', () => {
    const before = [
        message('user', [TEXT('hello'), IMG('one')]),
        message('assistant', [TEXT('hi')]),
        message('user', [TEXT('second')]),
    ];
    setPendingTransport({ parts: [IMG('current')], messages: before, anchorText: ['second'] });

    const rewritten = [
        message('system', [TEXT('[SYSTEM]')]),
        message('user', [TEXT('[Runtime]')]),
        message('assistant', [TEXT('[Kernel]')]),
        message('user', [TEXT('[Action]')]),
    ];

    const result = applyTransportProjection(rewritten, getPendingTransport());

    assert.equal(result.changed, true);
    assert.equal(result.report.reason, 'rewritten');
    assert.equal(result.report.detection.reason, 'message-count');
    assert.equal(result.messages.length, 4);
    assert.equal(result.messages[3].content.at(-1).image_url.url, 'current');
    assert.equal(rewritten[3].content.length, 1);
});

test('appends a user when the rewritten request ends with an assistant', () => {
    const before = [message('user', [TEXT('hello')])];
    setPendingTransport({ parts: [IMG('current')], messages: before });

    const rewritten = [
        message('system', [TEXT('router')]),
        message('assistant', [TEXT('prefill')]),
    ];
    const result = applyTransportProjection(rewritten, getPendingTransport());

    assert.equal(result.changed, true);
    assert.equal(result.report.mode, 'append');
    assert.equal(result.messages.at(-1).role, 'user');
    assert.equal(result.messages.at(-1).content[0].text, '【本轮附件】');
    assert.equal(result.messages.at(-1).content.at(-1).image_url.url, 'current');
});

test('does not duplicate an image that is already in the final body', () => {
    const before = [message('user', [TEXT('hello'), IMG('current')])];
    setPendingTransport({ parts: [IMG('current')], messages: before });

    const body = [message('user', [TEXT('hello'), IMG('current')])];
    const result = applyTransportProjection(body, getPendingTransport());

    assert.equal(result.changed, false);
    assert.equal(result.report.reason, 'already-present');
    assert.equal(result.messages, body);
});

test('does not insert a user in the middle of a tool flow', () => {
    const before = [message('user', [TEXT('hello')])];
    setPendingTransport({ parts: [IMG('current')], messages: before });

    const body = [
        message('assistant', [{ type: 'tool_call', id: 'call-1' }]),
        { role: 'tool', tool_call_id: 'call-1', content: 'ok' },
    ];
    const result = applyTransportProjection(body, getPendingTransport());

    assert.equal(result.changed, false);
    assert.equal(result.report.reason, 'tool-flow-skip');
});

test('media signatures survive provider-specific shapes', () => {
    const a = mediaPartSignature({ type: 'image_url', image_url: { url: 'same' } });
    const b = mediaPartSignature({ type: 'image_url', imageUrl: { url: 'same' } });
    assert.equal(a, b);
    assert.notEqual(a, mediaPartSignature({ type: 'image_url', image_url: { url: 'other' } }));
});

test('isGenerateRequest only matches the chat-completion generate endpoint', () => {
    assert.equal(isGenerateRequest('/api/backends/chat-completions/generate'), true);
    assert.equal(isGenerateRequest('https://host/api/backends/openai/generate?x=1'), true);
    assert.equal(isGenerateRequest('/api/backends/chat-completions/generate/extra'), true);
    assert.equal(isGenerateRequest('/api/backends/text-completions/generate'), false);
    assert.equal(isGenerateRequest('/api/chats/save'), false);
});

test('fetch bridge sees the body after a preset rewrote the whole messages array', async () => {
    const calls = [];
    const inner = async (input, init) => {
        calls.push(JSON.parse(init.body));
        return { ok: true, status: 200 };
    };
    const target = { fetch: inner };

    const before = [
        message('user', [TEXT('hello'), IMG('one')]),
        message('assistant', [TEXT('hi')]),
        message('user', [TEXT('second')]),
    ];
    setPendingTransport({ parts: [IMG('current')], messages: before });

    assert.equal(installFetchBridge({ target, rechainPresetEngine: false }), true);
    const bridge = target.fetch;

    // This wrapper plays the role of the Kunlun preset: it replaces messages
    // after the event and then calls its captured `original`, which is our
    // bridge. The bridge must therefore see the rewritten body.
    target.fetch = async (input, init) => {
        const body = JSON.parse(init.body);
        body.messages = [
            message('system', [TEXT('[SYSTEM_PIPELINE_CONTROLLER]')]),
            message('user', [TEXT('[Runtime Router]')]),
            message('assistant', [TEXT('[Execution Kernel]')]),
            message('user', [TEXT('[Action Directive]')]),
        ];
        return bridge(input, { ...init, body: JSON.stringify(body) });
    };

    await target.fetch('/api/backends/chat-completions/generate', {
        method: 'POST',
        body: JSON.stringify({ messages: before }),
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].messages.length, 4);
    assert.equal(calls[0].messages[3].content.at(-1).image_url.url, 'current');
    assert.equal(getLastTransportReport().reason, 'rewritten');
});

test('fetch bridge leaves non-generate requests alone and keeps pending', async () => {
    const calls = [];
    const inner = async (_input, init) => {
        calls.push(init);
        return { ok: true, status: 200 };
    };
    const target = { fetch: inner };
    setPendingTransport({
        parts: [IMG('current')],
        messages: [message('user', [TEXT('hello')])],
    });

    installFetchBridge({ target, rechainPresetEngine: false });
    await target.fetch('/api/chats/save', { method: 'POST', body: '{}' });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].body, '{}');
    assert.ok(getPendingTransport());
});

test('re-chains a known preset engine so the bridge runs inside it', async () => {
    const calls = [];
    const native = async (_input, init) => {
        calls.push(JSON.parse(init.body));
        return { ok: true, status: 200 };
    };
    const target = { fetch: native };

    const rewrite = (body) => ({
        ...body,
        messages: [
            message('system', [TEXT('router')]),
            message('user', [TEXT('directive')]),
        ],
    });

    const engine = {
        isInstalled: true,
        enabled: true,
        dispose() {
            target.fetch = native;
            this.isInstalled = false;
        },
        install(t) {
            const inner = t.fetch;
            t.fetch = async (input, init) => {
                const body = rewrite(JSON.parse(init.body));
                return inner(input, { ...init, body: JSON.stringify(body) });
            };
            this.isInstalled = true;
        },
    };
    target.fetch = async (input, init) => {
        const body = rewrite(JSON.parse(init.body));
        return native(input, { ...init, body: JSON.stringify(body) });
    };
    target.fetch[Symbol.for('__ATE_FETCH_HOOK__')] = { original: native, instance: engine };
    target.__antiTruncationEngine = engine;

    setPendingTransport({
        parts: [IMG('current')],
        messages: [message('user', [TEXT('hello')])],
    });

    assert.equal(installFetchBridge({ target }), true);
    assert.equal(getTransportInstallInfo().ordering, 'rechained');

    await target.fetch('/api/backends/chat-completions/generate', {
        method: 'POST',
        body: JSON.stringify({ messages: [message('user', [TEXT('hello')])] }),
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].messages.at(-1).content.at(-1).image_url.url, 'current');
});

test('event projection leaves a pending payload for the transport bridge', async () => {
    const chat = [{ is_user: true, extra: { media: [{ type: 'image', url: 'current' }] } }];
    const generateData = {
        messages: [
            message('user', [TEXT('hello'), IMG('old')]),
            message('assistant', [TEXT('hi')]),
            message('user', [TEXT('latest')]),
        ],
    };

    await applySettingsReadyToEvent(
        generateData,
        { enabled: true, restore: true, injection: 'merge' },
        { chat },
        deps,
    );

    const pending = getPendingTransport();
    assert.ok(pending);
    assert.equal(pending.parts.length, 1);
    assert.equal(pending.parts[0].image_url.url, 'data:image/png;base64,AAAA');

    const rewritten = [
        message('system', [TEXT('router')]),
        message('user', [TEXT('directive')]),
    ];
    const result = applyTransportProjection(rewritten, pending);

    assert.equal(result.changed, true);
    assert.equal(result.messages.at(-1).content.at(-1).image_url.url, pending.parts[0].image_url.url);
});
