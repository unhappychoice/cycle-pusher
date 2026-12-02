const assert = require('node:assert/strict');
const { test } = require('node:test');
const Pusher = require('pusher-js');
const { MainPusherSource } = require('../dist/MainPusherSource');

test('delivers a synchronous channel authorization failure exactly once', (t) => {
    t.mock.method(Pusher.prototype, 'connect', () => {});
    const authorize = t.mock.fn((_params, callback) => {
        callback(new Error('Authorization denied'), null);
    });
    const pusher = new Pusher('test-app-key', {
        cluster: 'eu',
        channelAuthorization: { customHandler: authorize },
    });
    pusher.connection.state = 'connected';
    pusher.connection.socket_id = '1.2';
    const source = new MainPusherSource(pusher);
    const failures = [];
    const expected = [{ type: 'AuthError', error: 'Authorization denied' }];

    const firstFailure$ = source.select('private-room', 'pusher:subscription_error');
    const secondFailure$ = source.select('private-room', 'pusher:subscription_error');
    source.select('private-room', 'message')
        .addListener({ next: (payload) => failures.push(payload) });
    assert.deepEqual(failures, []);

    secondFailure$.addListener({ next: (payload) => failures.push(payload) });
    assert.deepEqual(failures, expected);

    firstFailure$.addListener({ next: (payload) => failures.push(payload) });

    assert.deepEqual(failures, expected);
    assert.equal(authorize.mock.callCount(), 1);
});
