const assert = require('node:assert/strict');
const attachMockTransport = require('./mock-transport.cjs');
const { test } = require('node:test');
const Pusher = require('pusher-js');
const { installAuthorization, resolveAuthorization } = require('../dist/authorization');
const { MainPusherSource } = require('../dist/MainPusherSource');

test('replays a buffered authorization failure to a metadata selector before retrying', (t) => {
    t.mock.method(Pusher.prototype, 'connect', () => {});
    const authorize = t.mock.fn((_params, callback) => {
        if (authorize.mock.callCount() === 0) {
            callback(new Error('Authorization denied'), null);
        } else {
            callback(null, { auth: 'test-app-key:test-signature' });
        }
    });
    const pusher = new Pusher('test-app-key', {
        cluster: 'eu',
        channelAuthorization: { customHandler: authorize },
    });
    pusher.connection.state = 'connected';
    attachMockTransport(pusher.connection);
    pusher.connection.socket_id = '1.2';
    t.mock.method(pusher, 'send_event', () => true);
    const source = new MainPusherSource(pusher);
    t.after(() => source.dispose());
    const channel = 'private-room';
    const errorEvent = 'pusher:subscription_error';
    const metadataFailures = [];

    source.select(channel, 'message').addListener({ next: assert.fail });
    assert.equal(authorize.mock.callCount(), 1);

    source.selectWithMetadata(channel, errorEvent)
        .addListener({ next: (payload) => metadataFailures.push(payload) });
    assert.deepEqual(metadataFailures, [
        { data: { type: 'AuthError', error: 'Authorization denied' }, metadata: {} },
    ]);
    assert.equal(authorize.mock.callCount(), 1);

    source.select(channel, errorEvent).addListener({ next: assert.fail });
    assert.equal(authorize.mock.callCount(), 2);
    assert.equal(metadataFailures.length, 1);
});

test('replays a buffered failure and retries when a fresh message selector starts', (t) => {
    t.mock.method(Pusher.prototype, 'connect', () => {});
    let authorizationFixed = false;
    const authorize = t.mock.fn((_params, callback) => {
        if (!authorizationFixed) {
            callback(new Error('Authorization denied'), null);
        } else {
            callback(null, { auth: 'test-app-key:test-signature' });
        }
    });
    const pusher = new Pusher('test-app-key', {
        cluster: 'eu',
        channelAuthorization: { customHandler: authorize },
    });
    pusher.connection.state = 'connected';
    attachMockTransport(pusher.connection);
    pusher.connection.socket_id = '1.2';
    t.mock.method(pusher, 'send_event', () => true);
    const source = new MainPusherSource(pusher);
    t.after(() => source.dispose());
    const channel = 'private-room';
    const errorEvent = 'pusher:subscription_error';
    const failures = [];

    source.select(channel, 'message').addListener({ next: assert.fail });
    assert.equal(authorize.mock.callCount(), 1);

    source.select(channel, errorEvent).addListener({ next: (payload) => failures.push(payload) });
    assert.deepEqual(failures, [{ type: 'AuthError', error: 'Authorization denied' }]);
    assert.equal(authorize.mock.callCount(), 1);

    authorizationFixed = true;
    const messages$ = source.select(channel, 'message');
    assert.equal(authorize.mock.callCount(), 1);

    messages$.addListener({ next: assert.fail });
    assert.equal(authorize.mock.callCount(), 2);
    assert.deepEqual(authorize.mock.calls[1].arguments[0], authorize.mock.calls[0].arguments[0]);
    assert.equal(failures.length, 1);
});

[
    ['select', 'selectWithMetadata', { type: 'AuthError', error: 'Room access denied' }],
    ['selectWithMetadata', 'select', {
        data: { type: 'AuthError', error: 'Room access denied' },
        metadata: {},
    }],
].forEach(([firstSelector, secondSelector, expected]) => {
    test(`replays only the latest buffered authorization failure once through ${firstSelector}`, (t) => {
        t.mock.method(Pusher.prototype, 'connect', () => {});
        const failures = ['Session expired', 'Room access denied'];
        const authorize = t.mock.fn((_params, callback) => {
            const failure = failures[authorize.mock.callCount()];
            if (failure) {
                callback(new Error(failure), null);
            } else {
                callback(null, { auth: 'test-app-key:test-signature' });
            }
        });
        const pusher = new Pusher('test-app-key', {
            cluster: 'eu',
            channelAuthorization: { customHandler: authorize },
        });
        pusher.connection.state = 'connected';
        attachMockTransport(pusher.connection);
        pusher.connection.socket_id = '1.2';
        t.mock.method(pusher, 'send_event', () => true);
        const source = new MainPusherSource(pusher);
        t.after(() => source.dispose());
        const channel = 'private-room';
        const errorEvent = 'pusher:subscription_error';
        const received = [];

        source.select(channel, 'message').addListener({ next: assert.fail });
        source.select(channel, 'announcement').addListener({ next: assert.fail });
        assert.equal(authorize.mock.callCount(), 2);

        source[firstSelector](channel, errorEvent).addListener({ next: (failure) => received.push(failure) });
        assert.deepEqual(received, [expected]);
        assert.equal(authorize.mock.callCount(), 2);

        source[secondSelector](channel, errorEvent).addListener({ next: assert.fail });
        assert.equal(authorize.mock.callCount(), 3);
        assert.deepEqual(received, [expected]);
    });
});

function failingAuthorization(t) {
    t.mock.method(Pusher.prototype, 'connect', () => {});
    let attempts = 0;
    const authorize = (_params, callback) => callback(new Error(`Denied ${++attempts}`), null);
    const pusher = new Pusher('test-app-key', {
        cluster: 'eu',
        channelAuthorization: { customHandler: authorize },
    });
    pusher.connection.state = 'connected';
    attachMockTransport(pusher.connection);
    pusher.connection.socket_id = '1.2';
    const source = new MainPusherSource(pusher);
    t.after(() => source.dispose());
    return { source, attempts: () => attempts };
}

['select', 'selectWithMetadata'].forEach(selector => {
    test(`${selector} started from a failed state receives each authorization failure once in order`, t => {
        const { source, attempts } = failingAuthorization(t);
        const channel = 'private-room';
        const received = [];
        const failure = attempt => {
            const data = { type: 'AuthError', error: `Denied ${attempt}` };
            return selector === 'select' ? data : { data, metadata: {} };
        };

        let listening = false;
        source.selectSubscriptionState(channel).addListener({ next: state => {
            if (state.status !== 'failed' || listening) return;
            listening = true;
            source[selector](channel, 'pusher:subscription_error')
                .addListener({ next: error => received.push(error) });
        } });
        assert.deepEqual(received, [failure(1)]);
        assert.equal(attempts(), 1);

        source.select(channel, 'message').addListener({ next: assert.fail });
        assert.deepEqual(received, [failure(1), failure(2)]);
        assert.equal(attempts(), 2);
    });
});

test('an existing error listener receives the original failure before a retry from failed state', t => {
    const { source, attempts } = failingAuthorization(t);
    const channel = 'private-room';
    const received = [];
    const retried = [];
    source.selectSubscriptionState(channel).addListener({ next: state => {
        if (state.status !== 'failed' || attempts() !== 2) return;
        source.selectWithMetadata(channel, 'pusher:subscription_error')
            .addListener({ next: event => retried.push(event.data.error) });
    } });
    source.select(channel, 'pusher:subscription_error')
        .addListener({ next: error => received.push(error.error) });

    source.select(channel, 'message').addListener({ next: assert.fail });
    assert.deepEqual(received, ['Denied 1', 'Denied 2', 'Denied 3']);
    assert.deepEqual(retried, ['Denied 3']);
});

test('shared metadata observers receive authorization retries after an earlier observer throws', t => {
    const { source } = failingAuthorization(t);
    const errors$ = source.selectWithMetadata('private-room', 'pusher:subscription_error');
    const failure = new Error('Metadata listener failed');
    const report = t.mock.method(console, 'error', () => {});
    const received = [];
    errors$.addListener({ next: ({ data }) => {
        if (data.error === 'Denied 2') throw failure;
    } });
    errors$.addListener({ next: ({ data }) => received.push(data.error) });

    source.select('private-room', 'message').addListener({ next: assert.fail });

    assert.deepEqual(received, ['Denied 2']);
    assert.deepEqual(report.mock.calls.map(call => call.arguments), [
        ['Pusher receive selector threw', failure]
    ]);
});

test('a synchronous retry from a metadata listener preserves failure order for payload listeners', t => {
    const { source, attempts } = failingAuthorization(t);
    const channel = 'private-room';
    const metadataErrors = [];
    const payloadErrors = [];
    source.selectWithMetadata(channel, 'pusher:subscription_error').addListener({ next: ({ data }) => {
        metadataErrors.push(data.error);
        if (data.error === 'Denied 2') source.select(channel, 'message').addListener({ next: assert.fail });
    } });
    source.select(channel, 'pusher:subscription_error')
        .addListener({ next: error => payloadErrors.push(error.error) });

    assert.equal(attempts(), 3);
    assert.deepEqual(metadataErrors, ['Denied 1', 'Denied 2', 'Denied 3']);
    assert.deepEqual(payloadErrors, ['Denied 2', 'Denied 3']);
});

test('synchronous retries yield to timers and release failures in order', { timeout: 5000 }, async t => {
    const { source } = failingAuthorization(t);
    const channel = 'private-room';
    const event = 'pusher:subscription_error';
    const total = 1001;
    const metadata = [];
    const payloads = [];
    let peakRetained = 0;
    const finished = Promise.withResolvers();
    const progress = new Promise(resolve => setTimeout(() => resolve(metadata.length), 0));

    source.selectWithMetadata(channel, event).addListener({ next: ({ data }) => {
        metadata.push(data.error);
        if (metadata.length > 1 && metadata.length < total) source.select(channel, 'message').addListener({});
    } });
    assert.deepEqual(metadata, ['Denied 1']);
    const queue = source.channelState.receivers.get(channel).authorizationFailures;
    source.select(channel, event).addListener({ next: error => {
        payloads.push(error.error);
        peakRetained = Math.max(peakRetained, queue.size);
        if (payloads.length === total - 1) finished.resolve();
    } });

    assert.ok(await progress < total);
    assert.equal(queue.size, 1);
    await finished.promise;
    const expected = Array.from({ length: total }, (_, index) => `Denied ${index + 1}`);
    assert.deepEqual(metadata, expected);
    assert.deepEqual(payloads, expected.slice(1));
    assert.ok(peakRetained <= 2);
    assert.equal(queue.size, 0);
});

test('disposing cancels deferred authorization failures', async t => {
    const { source, attempts } = failingAuthorization(t);
    const channel = 'private-room';
    let delivered = 0;
    source.select(channel, 'pusher:subscription_error').addListener({ next: () => {
        if (++delivered < 1000) source.select(channel, 'message').addListener({});
    } });

    const queue = source.channelState.receivers.get(channel).authorizationFailures;
    const before = delivered;
    assert.equal(attempts(), before + 1);
    assert.equal(queue.size, 1);
    source.dispose();
    assert.equal(queue.size, 0);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(delivered, before);
});

test('delivers a synchronous channel authorization failure exactly once', (t) => {
    t.mock.method(Pusher.prototype, 'connect', () => {});
    const payload = { channelName: 'private-room', eventName: 'client-message', data: {} };
    let source;
    const authorize = t.mock.fn((_params, callback) => {
        const attempt = authorize.mock.callCount() + 1;
        if (attempt === 1) source.send(payload);
        callback(new Error(`Authorization denied on attempt ${attempt}`), null);
    });
    const pusher = new Pusher('test-app-key', {
        cluster: 'eu',
        channelAuthorization: { customHandler: authorize },
    });
    pusher.connection.state = 'connected';
    attachMockTransport(pusher.connection);
    pusher.connection.socket_id = '1.2';
    source = new MainPusherSource(pusher);
    const sendErrors = [];
    source.selectSendErrors(payload.channelName).addListener({ next: error => sendErrors.push(error) });
    const firstFailures = [];
    const secondFailures = [];
    const messages = [];
    const metadataFailures = [];
    const failure = attempt => ({ type: 'AuthError', error: `Authorization denied on attempt ${attempt}` });

    const firstFailure$ = source.select('private-room', 'pusher:subscription_error');
    const secondFailure$ = source.select('private-room', 'pusher:subscription_error');
    source.selectWithMetadata('private-room', 'pusher:subscription_error')
        .addListener({ next: (payload) => metadataFailures.push(payload) });
    assert.deepEqual(metadataFailures, [{ data: failure(1), metadata: {} }]);

    secondFailure$.addListener({ next: (payload) => secondFailures.push(payload) });
    assert.equal(authorize.mock.callCount(), 2);
    assert.deepEqual(secondFailures, [failure(2)]);
    assert.deepEqual(metadataFailures, [1, 2].map(attempt => ({ data: failure(attempt), metadata: {} })));
    assert.deepEqual(sendErrors, [{ payload, reason: 'subscription-error', cause: failure(1) }]);

    firstFailure$.addListener({ next: (payload) => firstFailures.push(payload) });
    assert.deepEqual(firstFailures, [failure(3)]);
    assert.deepEqual(secondFailures, [failure(2), failure(3)]);
    assert.equal(authorize.mock.callCount(), 3);

    source.select('private-room', 'message')
        .addListener({ next: (payload) => messages.push(payload) });
    assert.deepEqual(metadataFailures, [1, 2, 3, 4].map(attempt => ({ data: failure(attempt), metadata: {} })));
    assert.deepEqual(firstFailures, [failure(3), failure(4)]);
    assert.deepEqual(secondFailures, [failure(2), failure(3), failure(4)]);
    assert.deepEqual(messages, []);
    assert.equal(authorize.mock.callCount(), 4);
});

function connectWithAuthorizer(t, customHandler) {
    t.mock.method(Pusher.prototype, 'connect', () => {});
    const options = { cluster: 'eu', channelAuthorization: { customHandler } };
    const pusher = new Pusher('test-app-key', options);
    Object.assign(pusher.connection, { state: 'connected', socket_id: '1.2' });
    attachMockTransport(pusher.connection);
    const authorization = installAuthorization(pusher, resolveAuthorization(options));
    t.after(() => authorization.dispose());
    return pusher;
}

test('synchronous custom authorization keeps the original socket ID', (t) => {
    const pusher = connectWithAuthorizer(t, (params, callback) => {
        params.socketId = '3.4';
        callback(null, { auth: 'signed' });
    });
    const callback = t.mock.fn();
    const request = { socketId: '1.2', channelName: 'private-room' };
    pusher.config.channelAuthorizer(request, callback);

    assert.deepEqual(callback.mock.calls.map(call => call.arguments), [[null, { auth: 'signed' }]]);
    assert.equal(request.socketId, '1.2');
});

test('asynchronous custom authorization keeps the original presence validation rules', async (t) => {
    const pusher = connectWithAuthorizer(t, async (params, callback) => {
        await Promise.resolve();
        params.channelName = 'private-room';
        callback(null, { auth: 'signed', channel_data: '{}' });
    });
    const callback = t.mock.fn();
    pusher.config.channelAuthorizer({ socketId: '1.2', channelName: 'presence-room' }, callback);
    await Promise.resolve();

    assert.equal(callback.mock.callCount(), 1);
    const [error, data] = callback.mock.calls[0].arguments;
    assert.equal(error.message, 'Invalid presence authorization channel_data');
    assert.equal(data, null);
});

test('custom authorization cannot redirect a late result to a replacement socket ID', (t) => {
    const authorize = t.mock.fn();
    const pusher = connectWithAuthorizer(t, authorize);
    const callback = t.mock.fn();
    pusher.config.channelAuthorizer({ socketId: '1.2', channelName: 'private-room' }, callback);
    const [params, complete] = authorize.mock.calls[0].arguments;
    pusher.connection.socket_id = '3.4';
    params.socketId = '3.4';
    complete(null, { auth: 'signed' });

    assert.equal(callback.mock.callCount(), 0);
});

test('custom authorization discards a result when a new transport reuses the socket ID', (t) => {
    const authorize = t.mock.fn();
    const pusher = connectWithAuthorizer(t, authorize);
    const callback = t.mock.fn();
    pusher.config.channelAuthorizer({ socketId: '1.2', channelName: 'private-room' }, callback);
    const [, complete] = authorize.mock.calls[0].arguments;
    attachMockTransport(pusher.connection);
    complete(null, { auth: 'signed' });

    assert.equal(callback.mock.callCount(), 0);
});
