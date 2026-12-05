const assert = require("node:assert/strict");
const {EventEmitter} = require("node:events");
const {test} = require("node:test");
const {setImmediate: nextTurn} = require("node:timers/promises");
const Pusher = require("pusher-js");
const Stream = require("xstream").default;
const {makePusherDriver} = require("../dist");
const {MainPusherSource} = require("../dist/MainPusherSource");

test("a stalled AJAX authorization times out and can be retried on the same connection", (t) => {
    const channel = "private-chat";
    const socketId = "123.456";
    const endpoint = "/test/channel-auth";
    t.mock.timers.enable({apis: ["setTimeout"]});
    const requests = mockAuthorizationRequests(t);
    t.mock.method(Pusher.prototype, "connect", () => {});
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {
            endpoint,
            transport: "ajax",
            params: {static: "a b"},
            paramsProvider: () => ({dynamic: "c&d"}),
            headers: {"X-Static": "one"},
            headersProvider: () => ({"X-Dynamic": "two"}),
        },
    })(Stream.empty());
    const pusher = Pusher.instances.at(-1);
    pusher.connection.state = "connected";
    pusher.connection.socket_id = socketId;
    const sendEvent = t.mock.method(pusher, "send_event", () => true);
    const errors = [];
    const messages = [];
    const errorSubscription = source.select(channel, "pusher:subscription_error")
        .subscribe({next: error => errors.push(error)});
    t.after(() => errorSubscription.unsubscribe());

    assert.equal(requests.length, 1);
    t.mock.timers.tick(9_999);
    assert.deepEqual(errors, []);
    assert.equal(requests[0].abort.mock.callCount(), 0);
    t.mock.timers.tick(1);
    assert.equal(requests[0].abort.mock.callCount(), 1);
    assert.deepEqual(errors, [{type: "AuthError", error: "Channel authorization timed out"}]);

    const messageSubscription = source.select(channel, "message")
        .subscribe({next: message => messages.push(message)});
    t.after(() => messageSubscription.unsubscribe());
    assert.equal(requests.length, 2);
    requests.forEach(xhr => {
        assert.deepEqual(xhr.open.mock.calls[0].arguments, ["POST", endpoint, true]);
        assert.deepEqual(xhr.send.mock.calls[0].arguments, [
            `socket_id=${socketId}&channel_name=${channel}&static=a%20b&dynamic=c%26d`,
        ]);
        assert.deepEqual(xhr.setRequestHeader.mock.calls.map(call => call.arguments), [
            ["Content-Type", "application/x-www-form-urlencoded"],
            ["X-Static", "one"],
            ["X-Dynamic", "two"],
        ]);
    });

    finishAuthorization(requests[0], "test-key:expired");
    assert.equal(sendEvent.mock.callCount(), 0);
    assert.equal(pusher.channel(channel).subscriptionPending, true);
    finishAuthorization(requests[1], "test-key:retry");
    assert.deepEqual(sendEvent.mock.calls.map(call => call.arguments), [
        ["pusher:subscribe", {auth: "test-key:retry", channel, channel_data: undefined}],
    ]);
    pusher.connection.emit("message", {channel, event: "pusher_internal:subscription_succeeded", data: {}});
    const data = {text: "hello"};
    pusher.connection.emit("message", {channel, event: "message", data});
    t.mock.timers.tick(10_000);
    assert.equal(pusher.connection.state, "connected");
    assert.equal(pusher.channel(channel).subscribed, true);
    assert.deepEqual(messages, [data]);
    assert.equal(errors.length, 1);
    assert.equal(requests[0].abort.mock.callCount(), 1);
    assert.equal(requests[1].abort.mock.callCount(), 0);
});

for (const event of ["dispose", "connecting", "disconnected", "closed"]) {
    test(`a stalled AJAX authorization is cancelled on ${event}`, (t) => {
        t.mock.timers.enable({apis: ["setTimeout"]});
        const setDeadline = t.mock.method(globalThis, "setTimeout");
        const clearDeadline = t.mock.method(globalThis, "clearTimeout");
        const requests = mockAuthorizationRequests(t);
        t.mock.method(Pusher.prototype, "connect", () => {});
        const source = makePusherDriver("test-key", {cluster: "test"})(Stream.empty());
        t.after(() => source.dispose());
        const pusher = Pusher.instances.at(-1);
        const {connection} = pusher;
        const transport = new EventEmitter();
        transport.bind = transport.on;
        transport.unbind = transport.off;
        const channel = "private-chat";
        connection.state = "connected";
        connection.socket_id = "123.456";
        connection.connection = transport;
        const sendEvent = t.mock.method(pusher, "send_event", () => true);
        const unbind = t.mock.method(connection, "unbind");
        const errors = [];
        source.select(channel, "pusher:subscription_error").addListener({
            next: error => errors.push(error),
        });
        assert.equal(requests.length, 1);
        const deadline = setDeadline.mock.calls.find(call => call.arguments[1] === 10_000).result;

        connection.connection = null;
        if (event === "dispose") {
            source.dispose();
            assert.equal(unbind.mock.calls.filter(call => call.arguments[0] === "connecting").length, 2);
            assert.equal(unbind.mock.calls.filter(call => call.arguments[0] === "disconnected").length, 2);
        } else if (event === "closed") {
            transport.emit("closed");
            assert.equal(requests[0].abort.mock.callCount(), 1);
            connection.state = "connecting";
            connection.emit("connecting");
        } else {
            connection.state = event;
            connection.emit(event);
        }

        assert.equal(requests[0].abort.mock.callCount(), 1);
        assert.ok(clearDeadline.mock.calls.some(call => call.arguments[0] === deadline));
        assert.equal(transport.listenerCount("closed"), 0);
        if (event !== "dispose") {
            connection.socket_id = "789.012";
            connection.state = "connected";
            connection.emit("connected", {socket_id: connection.socket_id});
            assert.equal(requests.length, 2);
        }

        finishAuthorization(requests[0], "test-key:obsolete");
        assert.equal(sendEvent.mock.callCount(), 0);
        assert.deepEqual(errors, []);
        if (event !== "dispose") {
            assert.equal(pusher.channel(channel).subscriptionPending, true);
            finishAuthorization(requests[1], "test-key:replacement");
            assert.deepEqual(sendEvent.mock.calls.map(call => call.arguments), [
                ["pusher:subscribe", {auth: "test-key:replacement", channel, channel_data: undefined}],
            ]);
            assert.equal(requests[1].abort.mock.callCount(), 0);
        }

        t.mock.timers.tick(10_000);
        assert.equal(requests[0].abort.mock.callCount(), 1);
        assert.deepEqual(errors, []);
    });
}

test("disposal during AJAX setup aborts the returned request", (t) => {
    const requests = mockAuthorizationRequests(t);
    t.mock.method(Pusher.prototype, "connect", () => {});
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {
            transport: "ajax",
            paramsProvider: () => {
                source.dispose();
                return {};
            },
        },
    })(Stream.empty());
    const pusher = Pusher.instances.at(-1);
    pusher.connection.state = "connected";
    pusher.connection.socket_id = "123.456";
    const callback = t.mock.fn();

    pusher.config.channelAuthorizer({channelName: "private-chat", socketId: "123.456"}, callback);

    assert.equal(requests.length, 1);
    assert.equal(requests[0].abort.mock.callCount(), 1);
    finishAuthorization(requests[0], "test-key:obsolete");
    assert.equal(callback.mock.callCount(), 0);
});

function mockAuthorizationRequests(t) {
    const requests = [];
    t.mock.method(Pusher.Runtime, "createXHR", () => {
        const xhr = {
            open: t.mock.fn(),
            setRequestHeader: t.mock.fn(),
            send: t.mock.fn(),
            abort: t.mock.fn(() => {
                Object.assign(xhr, {readyState: 4, status: 0});
                xhr.onreadystatechange();
            }),
        };
        requests.push(xhr);
        return xhr;
    });
    return requests;
}

function finishAuthorization(xhr, auth) {
    Object.assign(xhr, {readyState: 4, status: 200, responseText: JSON.stringify({auth})});
    xhr.onreadystatechange();
}

test("custom authorization ignores late results and clears timers after synchronous errors", (t) => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    t.mock.method(Pusher.prototype, "connect", () => {});
    const failure = new Error("Custom authorization failed");
    const customHandler = t.mock.fn(() => { throw failure; });
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {customHandler},
    })(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    pusher.connection.state = "connected";
    pusher.connection.socket_id = "123.456";
    const params = {channelName: "private-chat", socketId: pusher.connection.socket_id};
    const callback = t.mock.fn();
    const authorize = pusher.config.channelAuthorizer;

    assert.throws(() => authorize(params, callback), error => error === failure);
    t.mock.timers.tick(10_000);
    assert.equal(callback.mock.callCount(), 0);

    customHandler.mock.mockImplementation(() => {});
    authorize(params, callback);
    t.mock.timers.tick(10_000);
    assert.equal(callback.mock.callCount(), 1);
    const [error, data] = callback.mock.calls[0].arguments;
    assert.equal(error.message, "Channel authorization timed out");
    assert.equal(data, null);

    const [receivedParams, complete] = customHandler.mock.calls[1].arguments;
    assert.deepEqual(receivedParams, params);
    complete(null, {auth: "test-key:late"});
    assert.equal(callback.mock.callCount(), 1);
});

test("a selector started by a subscription error listener retries authorization", {timeout: 1000}, async (t) => {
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
    const onMessage = t.mock.fn();
    const onError = t.mock.fn(() => {
        const messages = source.select(channelName, "message").subscribe({next: onMessage});
        t.after(() => messages.unsubscribe());
    });
    const errors = source.select(channelName, "pusher:subscription_error").subscribe({next: onError});
    t.after(() => errors.unsubscribe());

    await nextTurn();
    assert.deepEqual(onError.mock.calls.map(call => call.arguments), [[{
        type: "AuthError",
        error: "Temporary authorization failure",
    }]]);
    assert.equal(sendEvent.mock.callCount(), 0);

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

test("the first listener receives a synchronous authorization failure", (t) => {
    t.mock.method(Pusher.prototype, "connect", () => {});
    const pusher = new Pusher("test-key", {
        cluster: "test",
        channelAuthorization: {
            customHandler: (_, callback) => callback(new Error("Authorization denied"), null),
        },
    });
    pusher.connection.state = "connected";
    pusher.connection.socket_id = "123.456";

    const source = new MainPusherSource(pusher);
    const errors = [];
    const subscription = source.select("private-chat", "pusher:subscription_error")
        .subscribe({next: error => errors.push(error)});
    t.after(() => subscription.unsubscribe());

    assert.deepEqual(errors, [{type: "AuthError", error: "Authorization denied"}]);
});

test("each roster selector start tries synchronous authorization once", (t) => {
    const authorize = t.mock.fn((_, callback) => {
        callback(new Error("Authorization denied"), null);
    });
    t.mock.method(Pusher.prototype, "connect", () => {});
    const pusher = new Pusher("test-key", {
        cluster: "test",
        channelAuthorization: {customHandler: authorize},
    });
    pusher.connection.state = "connected";
    pusher.connection.socket_id = "123.456";

    const source = new MainPusherSource(pusher);
    const first = source.selectMembers("presence-chat").subscribe({next: assert.fail});
    t.after(() => first.unsubscribe());
    assert.equal(authorize.mock.callCount(), 1);

    const second = source.selectMembers("presence-chat").subscribe({next: assert.fail});
    t.after(() => second.unsubscribe());
    assert.equal(authorize.mock.callCount(), 2);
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
    const subscriptions = events.map(values => source.selectWithMetadata(channelName, "update")
        .subscribe({next: value => values.push(value)}));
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
    assert.equal(bindGlobal.mock.callCount(), 1);

    const stop = async subscription => {
        subscription.unsubscribe();
        // xstream defers teardown of both the mapped stream and its input.
        await new Promise(resolve => setTimeout(resolve, 0));
        await new Promise(resolve => setTimeout(resolve, 0));
    };
    await stop(subscriptions[0]);
    assert.equal(unbindGlobal.mock.callCount(), 0);
    await stop(subscriptions[1]);
    assert.deepEqual(unbindGlobal.mock.calls.map(call => call.arguments), [bindGlobal.mock.calls[0].arguments]);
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
