const assert = require("node:assert/strict");
const {test} = require("node:test");
const {setImmediate: nextTurn} = require("node:timers/promises");
const Pusher = require("pusher-js");
const {MainPusherSource} = require("../dist/MainPusherSource");

class TestPusher extends Pusher {
    connect() {}
}

test("a fresh selector retries asynchronous authorization on the same connection", async (t) => {
    const channelName = "private-chat";
    const socketId = "123.456";
    const failure = new Error("Temporary authorization failure");
    const authorizer = t.mock.fn((_params, callback) => {
        const shouldFail = authorizer.mock.callCount() === 0;
        setImmediate(() => callback(shouldFail ? failure : null, shouldFail ? null : {auth: "test-token"}));
    });
    const pusher = new TestPusher("test-key", {
        cluster: "test",
        channelAuthorization: {customHandler: authorizer},
    });
    const {connection} = pusher;
    connection.state = "connected";
    connection.socket_id = socketId;
    const send = t.mock.method(connection, "send_event", () => true);

    const source = new MainPusherSource(pusher);
    const errors = t.mock.fn();
    const errorSubscription = source.select(channelName, "pusher:subscription_error").subscribe({next: errors});
    t.after(() => errorSubscription.unsubscribe());

    assert.equal(errors.mock.callCount(), 0);
    await nextTurn();
    assert.deepEqual(errors.mock.calls.map(call => call.arguments), [[{type: "AuthError", error: failure.message}]]);
    assert.equal(send.mock.callCount(), 0);

    const receive = t.mock.fn();
    const subscription = source.select(channelName, "message").subscribe({next: receive});
    t.after(() => subscription.unsubscribe());
    source.select(channelName, "typing");

    await nextTurn();
    assert.deepEqual(authorizer.mock.calls.map(call => call.arguments[0]), [
        {socketId, channelName},
        {socketId, channelName},
    ]);
    assert.deepEqual(send.mock.calls.map(call => call.arguments.slice(0, 2)), [
        ["pusher:subscribe", {auth: "test-token", channel_data: undefined, channel: channelName}],
    ]);

    connection.emit("message", {event: "pusher_internal:subscription_succeeded", channel: channelName, data: {}});
    assert.equal(pusher.channel(channelName).subscribed, true);
    source.select(channelName, "typing");
    assert.equal(authorizer.mock.callCount(), 2);

    const data = {text: "hello"};
    connection.emit("message", {event: "message", channel: channelName, data});
    assert.deepEqual(receive.mock.calls.map(call => call.arguments), [[data]]);
});
