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
    const sendErrors = [];
    const failedSends = source.selectSendErrors(channelName).subscribe({next: error => sendErrors.push(error)});
    t.after(() => {
        errors.unsubscribe();
        failedSends.unsubscribe();
    });
    const first = {channelName, eventName: "client-message", data: {text: "first"}};
    source.send(first);

    await nextTurn();
    assert.deepEqual(onError.mock.calls.map(call => call.arguments), [[{
        type: "AuthError",
        error: "Temporary authorization failure",
    }]]);
    assert.deepEqual(sendErrors, [{
        payload: first,
        reason: "subscription-error",
        cause: {type: "AuthError", error: "Temporary authorization failure"},
    }]);
    assert.equal(sendEvent.mock.callCount(), 0);

    const onMessage = t.mock.fn();
    const messages = source.select(channelName, "message").subscribe({next: onMessage});
    t.after(() => messages.unsubscribe());
    const second = {...first, data: {text: "second"}};
    source.send(second);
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
    assert.deepEqual(sendEvent.mock.calls.map(call => call.arguments), [
        ["pusher:subscribe", {auth, channel: channelName, channel_data: undefined}],
        ["client-message", second.data, channelName],
    ]);
    assert.equal(sendErrors.length, 1);

    const data = {text: "hello"};
    pusher.connection.emit("message", {channel: channelName, event: "message", data});
    assert.deepEqual(onMessage.mock.calls.map(call => call.arguments), [[data]]);
});

test("encrypted metadata selectors preserve falsy decrypted payloads and release their shared binding", async (t) => {
    const channelName = "private-encrypted-room";
    const key = Buffer.alloc(32);
    t.mock.method(Pusher.prototype, "connect", () => {});
    const pusher = new Pusher("test-key", {
        cluster: "test",
        channelAuthorization: {
            customHandler: (_, callback) => callback(null, {
                auth: "test-key:test-signature",
                shared_secret: key.toString("base64"),
            }),
        },
    });
    pusher.connection.state = "connected";
    t.mock.method(pusher, "send_event", () => true);
    const channel = pusher.subscribe(channelName);
    const bindGlobal = t.mock.method(channel, "bind_global");
    const unbindGlobal = t.mock.method(channel, "unbind_global");
    const source = new MainPusherSource(pusher);
    const events = [[], []];
    const selectors = events.map(() => source.selectWithMetadata(channelName, "update"));
    const lifecycleBindings = bindGlobal.mock.callCount();
    const subscriptions = selectors.map((selector, index) =>
        selector.subscribe({next: value => events[index].push(value)}));
    t.after(() => subscriptions.forEach(subscription => subscription.unsubscribe()));

    const send = (event, data) => {
        const nonce = channel.nacl.randomBytes(channel.nacl.secretbox.nonceLength);
        const ciphertext = channel.nacl.secretbox(Buffer.from(JSON.stringify(data)), nonce, key);
        pusher.connection.emit("message", {
            channel: channelName,
            event,
            data: {ciphertext: Buffer.from(ciphertext).toString("base64"), nonce: Buffer.from(nonce).toString("base64")},
        });
    };
    const payloads = [false, 0, "", null, "message"];
    send("other", false);
    payloads.forEach(data => send("update", data));
    const expected = payloads.map(data => ({data, metadata: {}}));
    assert.deepEqual(events, [expected, expected]);
    assert.equal(bindGlobal.mock.callCount(), lifecycleBindings + 1);

    const stop = async subscription => {
        subscription.unsubscribe();
        await new Promise(resolve => setTimeout(resolve, 0));
    };
    await stop(subscriptions[0]);
    assert.equal(unbindGlobal.mock.callCount(), 0);
    await stop(subscriptions[1]);
    assert.deepEqual(unbindGlobal.mock.calls.map(call => call.arguments), [
        bindGlobal.mock.calls[lifecycleBindings].arguments,
    ]);
});

test("presence selectors ignore a removal for an unknown member", (t) => {
    t.mock.method(Pusher.prototype, "connect", () => {});
    const pusher = new Pusher("test-key", {cluster: "test"});
    const source = new MainPusherSource(pusher);
    const channel = "presence-chat";
    const rosters = [];
    const removals = [];
    const roster = source.selectMembers(channel).subscribe({next: members => rosters.push(members)});
    const removed = source.selectMemberRemoved(channel).subscribe({next: member => removals.push(member)});
    t.after(() => {
        roster.unsubscribe();
        removed.unsubscribe();
    });

    const emit = (event, data) => pusher.connection.emit("message", {
        channel,
        event: `pusher_internal:${event}`,
        data,
    });
    const alice = {id: "alice", info: {name: "Alice"}};
    emit("subscription_succeeded", {presence: {hash: {alice: alice.info}, count: 1}});
    emit("member_removed", {user_id: "unknown"});
    assert.deepEqual(rosters, [[alice]]);
    assert.deepEqual(removals, []);

    emit("member_removed", {user_id: "alice"});
    assert.deepEqual(rosters, [[alice], []]);
    assert.deepEqual(removals, [alice]);
});
