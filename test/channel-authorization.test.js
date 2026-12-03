const assert = require('node:assert/strict');
const { test } = require('node:test');
const Pusher = require('pusher-js');
const { MainPusherSource } = require('../dist/MainPusherSource');

test('delivers a synchronous channel authorization failure exactly once', (t) => {
    t.mock.method(Pusher.prototype, 'connect', () => {});
    const authorize = t.mock.fn((_params, callback) => {
        const attempt = authorize.mock.callCount() + 1;
        callback(new Error(`Authorization denied on attempt ${attempt}`), null);
    });
    const pusher = new Pusher('test-app-key', {
        cluster: 'eu',
        channelAuthorization: { customHandler: authorize },
    });
    pusher.connection.state = 'connected';
    pusher.connection.socket_id = '1.2';
    const source = new MainPusherSource(pusher);
    const firstFailures = [];
    const secondFailures = [];
    const messages = [];
    const failure = attempt => ({ type: 'AuthError', error: `Authorization denied on attempt ${attempt}` });

    const firstFailure$ = source.select('private-room', 'pusher:subscription_error');
    const secondFailure$ = source.select('private-room', 'pusher:subscription_error');
    source.select('private-room', 'message')
        .addListener({ next: (payload) => messages.push(payload) });
    assert.deepEqual(messages, []);

    secondFailure$.addListener({ next: (payload) => secondFailures.push(payload) });
    assert.deepEqual(secondFailures, [failure(1)]);

    firstFailure$.addListener({ next: (payload) => firstFailures.push(payload) });
    assert.deepEqual(firstFailures, []);
    assert.equal(authorize.mock.callCount(), 3);

    source.select('private-room', 'message');
    assert.deepEqual(firstFailures, [failure(4)]);
    assert.deepEqual(secondFailures, [failure(1), failure(4)]);
    assert.deepEqual(messages, []);
    assert.equal(authorize.mock.callCount(), 4);
});
