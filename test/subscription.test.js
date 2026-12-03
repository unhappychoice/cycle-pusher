const assert = require("node:assert/strict");
const {test} = require("node:test");
const {setImmediate: nextTurn} = require("node:timers/promises");
const Pusher = require("pusher-js");
const {MainPusherSource} = require("../dist/MainPusherSource");

test("a fresh selector retries failed authorization on the same connection", {timeout: 1000}, async (t) => {
    const channelName = "private-chat";
    const socketId = "123.456";
    const auth = "test-key:test-signature";
    const authorize = t.mock.fn((_, callback) => {
        const firstAttempt = authorize.mock.callCount() === 0;
        setImmediate(() => firstAttempt
            ? callback(new Error("Temporary authorization failure"), null)
            : callback(null, {auth}));
    });

    t.mock.method(Pusher.prototype, "connect", () => {});
    const pusher = new Pusher("test-key", {
        cluster: "test",
        channelAuthorization: {customHandler: authorize},
    });
    pusher.connection.state = "connected";
    pusher.connection.socket_id = socketId;
    const sendEvent = t.mock.method(pusher, "send_event", () => true);
    const source = new MainPusherSource(pusher);
    const onError = t.mock.fn();
    const errors = source.select(channelName, "pusher:subscription_error").subscribe({next: onError});
    t.after(() => errors.unsubscribe());

    await nextTurn();
    assert.deepEqual(onError.mock.calls.map(call => call.arguments), [[{
        type: "AuthError",
        error: "Temporary authorization failure",
    }]]);
    assert.equal(sendEvent.mock.callCount(), 0);

    const onMessage = t.mock.fn();
    const messages = source.select(channelName, "message").subscribe({next: onMessage});
    t.after(() => messages.unsubscribe());
    await nextTurn();

    assert.deepEqual(authorize.mock.calls.map(call => call.arguments[0]), [
        {channelName, socketId},
        {channelName, socketId},
    ]);
    assert.deepEqual(sendEvent.mock.calls.map(call => call.arguments), [
        ["pusher:subscribe", {auth, channel: channelName, channel_data: undefined}],
    ]);
    pusher.connection.emit("message", {channel: channelName, event: "pusher_internal:subscription_succeeded", data: {}});
    assert.equal(pusher.channel(channelName).subscribed, true);

    const data = {text: "hello"};
    pusher.connection.emit("message", {channel: channelName, event: "message", data});
    assert.deepEqual(onMessage.mock.calls.map(call => call.arguments), [[data]]);
});
