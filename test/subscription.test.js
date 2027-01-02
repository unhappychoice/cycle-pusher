const assert = require("node:assert/strict");
const {EventEmitter} = require("node:events");
const authorizationParams = require("./authorization-params.cjs");
const attachMockTransport = require("./mock-transport.cjs");
const {test} = require("node:test");
const {setImmediate: nextTurn, setTimeout: delay} = require("node:timers/promises");
const Pusher = require("pusher-js");
const Stream = require("xstream").default;
const {makePusherDriver} = require("../dist");
const {MainPusherSource} = require("../dist/MainPusherSource");

test("authorizes once from a connected listener and retries on a fresh selector", (t) => {
    t.mock.method(Pusher.prototype, "connect", () => {});
    let attempts = 0;
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {
            customHandler: (_, callback) => {
                if (++attempts === 1) return callback(new Error("denied"), null);
                callback(null, {auth: "test-signature"});
            },
        },
    })(Stream.empty());
    t.after(() => source.dispose());
    const {connection} = Pusher.instances.at(-1);
    const errors = [];
    const channel = "private-test";
    source.connectionState().addListener({next: state => {
        if (state === "connected") {
            source.select(channel, "pusher:subscription_error").addListener({next: error => errors.push(error.error)});
        }
    }});

    const transport = completeHandshake(t, connection, "123.456");
    assert.equal(attempts, 1);
    assert.deepEqual(errors, ["denied"]);

    const messages = [];
    source.select(channel, "message").addListener({next: message => messages.push(message)});
    assert.equal(attempts, 2);
    assert.equal(transport.send_event.mock.callCount(), 1);
    transport.emit("message", {channel, event: "pusher_internal:subscription_succeeded", data: {}});
    transport.emit("message", {channel, event: "message", data: "hello"});
    assert.deepEqual(messages, ["hello"]);
    assert.deepEqual(errors, ["denied"]);
});

for (const scenario of ["idle", "active", "disconnect"]) {
    test(`connection state during synchronous authorization failure: ${scenario}`, t => {
        t.mock.method(Pusher.prototype, "connect", function () {
            this.connection.updateState("connecting");
        });
        const source = makePusherDriver("test-key", {
            cluster: "test",
            channelAuthorization: {customHandler: (_, callback) => callback(new Error("denied"), null)},
        })(Stream.empty());
        t.after(() => source.dispose());
        const socket = Pusher.instances.at(-1);
        const states = source.connectionState();
        const existing = [];
        const during = [];
        const once = [];
        if (scenario !== "idle") states.addListener({next: state => existing.push(state)});
        source.select("private-test", "pusher:subscription_error").addListener({next: () => {
            states.addListener({next: state => during.push(state)});
            states.take(1).addListener({next: state => once.push(state)});
            if (scenario === "disconnect") socket.disconnect();
        }});

        completeHandshake(t, socket.connection, "123.456");
        const after = [];
        states.take(1).addListener({next: state => after.push(state)});
        const finalState = scenario === "disconnect" ? "disconnected" : "connected";
        assert.deepEqual(existing, scenario === "idle" ? [] : ["connecting", finalState]);
        assert.deepEqual(during, scenario === "disconnect" ? ["connected", "disconnected"] : ["connected"]);
        assert.deepEqual(once, ["connected"]);
        assert.deepEqual(after, [finalState]);
    });
}

test("subscribes after a connection-state listener throws during the handshake", (t) => {
    t.mock.method(Pusher.prototype, "connect", function () {
        this.connection.updateState("connecting");
    });
    const source = makePusherDriver("test-key", {cluster: "test"})(Stream.empty());
    t.after(() => source.dispose());
    const {connection} = Pusher.instances.at(-1);
    const channel = "chat";
    const messages = t.mock.fn();
    const error = new Error("Connection-state listener failed");
    const report = t.mock.method(console, "error", () => {});
    source.select(channel, "message").addListener({next: messages});
    source.connectionState().addListener({next: state => {
        if (state === "connected") throw error;
    }});
    assert.equal(connection.state, "connecting");

    const transport = completeHandshake(t, connection, "123.456");
    assert.deepEqual(report.mock.calls.map(call => call.arguments), [
        ["Pusher connection state listener threw", error],
    ]);
    assert.deepEqual(transport.send_event.mock.calls.map(call => call.arguments), [
        ["pusher:subscribe", {auth: "", channel, channel_data: undefined}, undefined],
    ]);
    transport.emit("message", {channel, event: "pusher_internal:subscription_succeeded", data: {}});
    transport.emit("message", {channel, event: "message", data: "hello"});
    assert.deepEqual(messages.mock.calls.map(call => call.arguments), [["hello"]]);
});

for (const [name, prototype] of [["inherited properties", {internalToken: "sample"}], ["a null prototype", null]]) {
    test(`AJAX authorization and sign-in send only own parameters with ${name}`, t => {
        const requests = mockAuthorizationRequests(t);
        t.mock.method(Pusher.prototype, "connect", () => {});
        const options = {transport: "ajax", ...authorizationParams(prototype)};
        const source = makePusherDriver("test-key", {
            cluster: "test", channelAuthorization: options, userAuthentication: options,
        })(Stream.empty());
        t.after(() => source.dispose());
        const pusher = Pusher.instances.at(-1);
        completeHandshake(t, pusher.connection, "123.456");
        source.select("private-room", "message").addListener({next() {}});
        pusher.signin();

        assert.deepEqual(requests.map(xhr => xhr.send.mock.calls[0].arguments[0]), [
            "socket_id=123.456&channel_name=private-room&locale=en%20US&scope=a%26b",
            "socket_id=123.456&locale=en%20US&scope=a%26b",
        ]);
    });
}

test("AJAX rejects reserved authorization parameters before creating an XHR", async (t) => {
    for (const key of ["socket_id", "channel_name"]) {
        const params = {[key]: "custom value"};
        await t.test(`params: ${key}`, t => assertReservedAjaxParam(t, key, {channelAuthorization: {params}}));
        await t.test(`paramsProvider: ${key}`, t =>
            assertReservedAjaxParam(t, key, {channelAuthorization: {paramsProvider: () => params}}));

        for (const name of [key, key.replace("_", "%5F")]) {
            const endpoint = `/pusher/auth?tenant=blue&${name}=secret#fragment`;
            await t.test(`channelAuthorization.endpoint: ${name}`, t =>
                assertReservedAjaxParam(t, key, {channelAuthorization: {endpoint, transport: "ajax"}}));
            await t.test(`authEndpoint: ${name}`, t => assertReservedAjaxParam(t, key, {authEndpoint: endpoint}));
        }
    }
});

function assertReservedAjaxParam(t, key, options) {
    const requests = mockAuthorizationRequests(t);
    t.mock.method(Pusher.prototype, "connect", () => {});
    const source = makePusherDriver("test-key", {cluster: "test", ...options})(Stream.never());
    t.after(() => source.dispose());
    const {connection} = Pusher.instances.at(-1);
    connection.state = "connected";
    attachMockTransport(connection);
    connection.socket_id = "1.2";
    const errors = [];
    source.select("private-room", "pusher:subscription_error")
        .addListener({next: error => errors.push(error)});
    assert.deepEqual(requests, []);
    assert.deepEqual(errors, [{type: "AuthError", error: `Reserved channel authorization parameter: ${key}`}]);
}

test("a class-based AJAX authorization aborts at the deadline and can be retried", (t) => {
    const channel = "private-chat";
    const socketId = "123.456";
    const endpoint = "/test/channel-auth?tenant=a%20b&callback=allowed#section?socket_id=ignored";
    t.mock.timers.enable({apis: ["setTimeout"]});
    const requests = mockAuthorizationRequests(t);
    t.mock.method(Pusher.prototype, "connect", () => {});
    const sink = Stream.create();
    class ChannelAuthorization {
        endpoint = endpoint;
        transport = "ajax";
        params = {static: "a b", callback: "allowed"};
        paramsProvider = () => ({dynamic: "c&d"});
        headers = {"X-Static": "one"};
        headersProvider = () => ({"X-Dynamic": "two"});

        customHandler() {
            assert.fail("Pusher should ignore the prototype handler");
        }
    }
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: new ChannelAuthorization(),
    })(sink);
    const pusher = Pusher.instances.at(-1);
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    pusher.connection.socket_id = socketId;
    const sendEvent = t.mock.method(pusher, "send_event", () => true);
    const errors = [];
    const sendErrors = [];
    const messages = [];
    const outgoing = {channelName: channel, eventName: "client-message", data: "queued"};
    const sendErrorSubscription = source.selectSendErrors(channel)
        .subscribe({next: error => sendErrors.push(error)});
    t.after(() => sendErrorSubscription.unsubscribe());
    const errorSubscription = source.select(channel, "pusher:subscription_error")
        .subscribe({next: error => errors.push(error)});
    t.after(() => errorSubscription.unsubscribe());
    const states = [];
    const stateSubscription = source.selectSubscriptionState(channel).subscribe({next: state => states.push(state)});
    t.after(() => stateSubscription.unsubscribe());

    sink.shamefullySendNext(outgoing);
    assert.equal(requests.length, 1);
    t.mock.timers.tick(9_999);
    assert.deepEqual(errors, []);
    assert.deepEqual(sendErrors, []);
    assert.equal(requests[0].abort.mock.callCount(), 0);
    t.mock.timers.tick(1);
    assert.equal(requests[0].abort.mock.callCount(), 1);
    assert.deepEqual(errors, [{type: "AuthError", error: "Channel authorization timed out"}]);
    assert.deepEqual(sendErrors, [{payload: outgoing, reason: "subscription-error", cause: errors[0]}]);

    const failed = {status: "failed", cause: errors[0]};
    assert.deepEqual(states, [{status: "joining"}, failed]);
    const lateStates = [];
    const late = source.selectSubscriptionState(channel).subscribe({next: state => lateStates.push(state)});
    t.after(() => late.unsubscribe());
    assert.deepEqual(lateStates, [failed]);

    const messages$ = source.select(channel, "message");
    assert.equal(requests.length, 1);
    const messageSubscription = messages$.subscribe({next: message => messages.push(message)});
    t.after(() => messageSubscription.unsubscribe());
    assert.equal(requests.length, 2);
    assert.deepEqual(lateStates, [failed, {status: "joining"}]);
    requests.forEach(xhr => {
        assert.deepEqual(xhr.open.mock.calls[0].arguments, ["POST", endpoint, true]);
        assert.deepEqual(xhr.send.mock.calls[0].arguments, [
            `socket_id=${socketId}&channel_name=${channel}&static=a%20b&callback=allowed&dynamic=c%26d`,
        ]);
        assert.deepEqual(xhr.setRequestHeader.mock.calls.map(call => call.arguments), [
            ["Content-Type", "application/x-www-form-urlencoded"],
            ["X-Static", "one"],
            ["X-Dynamic", "two"],
        ]);
    });

    finishAuthorization(requests[0], {auth: "test-key:expired"});
    assert.equal(sendEvent.mock.callCount(), 0);
    assert.equal(pusher.channel(channel).subscriptionPending, true);
    finishAuthorization(requests[1], {auth: "test-key:retry"});
    assert.deepEqual(sendEvent.mock.calls.map(call => call.arguments), [
        ["pusher:subscribe", {auth: "test-key:retry", channel, channel_data: undefined}],
    ]);
    pusher.connection.emit("message", {channel, event: "pusher_internal:subscription_succeeded", data: {}});
    const data = {text: "hello"};
    pusher.connection.emit("message", {channel, event: "message", data});
    t.mock.timers.tick(10_000);
    assert.equal(pusher.connection.state, "connected");
    assert.equal(pusher.channel(channel).subscribed, true);
    assert.equal(sendEvent.mock.callCount(), 1);
    assert.deepEqual(messages, [data]);
    assert.equal(errors.length, 1);
    assert.equal(requests[0].abort.mock.callCount(), 1);
    assert.equal(requests[1].abort.mock.callCount(), 0);
});

test("disposing on reconnect aborts the runner started after the connecting notification", async (t) => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const initialConnect = t.mock.method(Pusher.prototype, "connect", () => {});
    const source = makePusherDriver("test-key", {cluster: "test"})(Stream.empty());
    const pusher = Pusher.instances.at(-1);
    const {connection} = pusher;
    t.after(() => {
        source.dispose();
        pusher.disconnect();
    });
    initialConnect.mock.restore();

    const replacement = mockConnection(t, "789.012");
    const abort = t.mock.fn(clearTimeout);
    const start = t.mock.fn((_priority, callback) => {
        const handshake = setTimeout(() => callback(null, {
            action: "connected", connection: replacement, activityTimeout: 120_000,
        }), 1);
        return {abort: () => abort(handshake)};
    });
    t.mock.method(connection.strategy, "isSupported", () => true);
    t.mock.method(connection.strategy, "connect", start);
    const initial = completeHandshake(t, connection, "123.456");
    const connected = t.mock.fn();
    connection.bind("connected", connected);
    source.select("chat", "message").addListener({});
    source.connectionState().addListener({next: state => {
        if (state === "connecting") source.dispose();
    }});
    assert.equal(initial.send_event.mock.calls[0].arguments[0], "pusher:subscribe");

    t.mock.timers.tick(10_000);
    assert.equal(start.mock.callCount(), 1);
    assert.equal(connection.state, "disconnected");
    assert.equal(abort.mock.callCount(), 0);

    await Promise.resolve();
    assert.equal(abort.mock.callCount(), 1);
    t.mock.timers.tick(connection.options.unavailableTimeout);
    assert.equal(connected.mock.callCount(), 0);
    assert.equal(connection.state, "disconnected");
});

test("acknowledgement timeout recovery skips the SDK channel registry", (t) => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    t.mock.method(Pusher.prototype, "connect", () => {});
    const source = makePusherDriver("test-key", {cluster: "test"})(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    const transport = completeHandshake(t, pusher.connection, "123.456");
    Array.from({length: 1_000}, (_, i) => `healthy-${i}`).forEach(channel => {
        pusher.subscribe(channel);
        transport.emit("message", {channel, event: "pusher_internal:subscription_succeeded", data: {}});
    });
    source.select("pending", "message").addListener({next: assert.fail});
    const allChannels = t.mock.method(pusher, "allChannels");

    t.mock.timers.tick(10_000);
    assert.equal(transport.close.mock.callCount(), 1);
    assert.equal(allChannels.mock.callCount(), 0);
});

test("disposing from a failed subscription state stops acknowledgement timeout recovery", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    t.mock.method(Pusher.prototype, "connect", () => {});
    const source = makePusherDriver("test-key", {cluster: "test"})(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    const transport = completeHandshake(t, pusher.connection, "123.456");
    const connect = t.mock.method(pusher, "connect", () => {});
    const states = [];
    const next = t.mock.fn();
    const complete = t.mock.fn();
    source.select("chat", "pusher:subscription_error").addListener({next, complete});
    source.selectSubscriptionState("chat").addListener({next: state => {
        states.push(state);
        if (state.status === "failed") source.dispose();
    }});

    t.mock.timers.tick(10_000);

    const cause = {type: "SubscriptionError", error: "Channel subscription acknowledgement timed out"};
    assert.deepEqual(states, [{status: "joining"}, {status: "failed", cause}]);
    assert.equal(complete.mock.callCount(), 1);
    assert.equal(next.mock.callCount(), 0);
    assert.equal(transport.close.mock.callCount(), 1);
    assert.equal(connect.mock.callCount(), 0);
});

test("coalesces acknowledgement timeouts across channels and allows an explicit retry", (t) => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    t.mock.method(Pusher.prototype, "connect", () => {});
    const channel = "private-chat";
    const peers = ["private-peer-one", "private-peer-two"];
    const healthy = "private-healthy";
    const authorize = ({channelName, socketId}, callback) => {
        const complete = () => callback(null, {auth: socketId});
        if (channelName === healthy) setTimeout(complete, 3_000);
        else complete();
    };
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {customHandler: authorize},
    })(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    const {connection} = pusher;
    const connect = t.mock.method(pusher, "connect", () => connection.updateState("connecting"));
    const initial = completeHandshake(t, connection, "123.456");
    const errors = [];
    const sendErrors = [];
    const successes = t.mock.fn();
    const messages = t.mock.fn();
    const healthyMessages = t.mock.fn();
    source.select(channel, "pusher:subscription_error").addListener({next: error => errors.push(error)});
    source.select(channel, "pusher:subscription_succeeded").addListener({next: successes});
    source.selectSendErrors(channel).addListener({next: error => sendErrors.push(error)});
    assert.equal(initial.send_event.mock.callCount(), 1);
    source.select(channel, "message").addListener({next: messages});
    const peerErrors = peers.map(peer => {
        const next = t.mock.fn();
        source.select(peer, "pusher:subscription_error").addListener({next});
        return next;
    });
    source.select(healthy, "message").addListener({next: healthyMessages});

    t.mock.timers.tick(3_000);
    t.mock.timers.tick(6_999);
    assert.deepEqual(errors, []);
    t.mock.timers.tick(1);
    const timeout = {type: "SubscriptionError", error: "Channel subscription acknowledgement timed out"};
    assert.deepEqual(errors, [timeout]);
    peerErrors.forEach(next => assert.equal(next.mock.callCount(), 0));
    assert.equal(initial.close.mock.callCount(), 1);
    assert.equal(connect.mock.callCount(), 1);
    assert.equal(pusher.channel(channel).subscriptionPending, false);

    const retry = completeHandshake(t, connection, "789.012");
    assert.deepEqual(retry.send_event.mock.calls[0].arguments, [
        "pusher:subscribe", {auth: "789.012", channel, channel_data: undefined}, undefined,
    ]);
    const acknowledgement = {channel, event: "pusher_internal:subscription_succeeded", data: {}};
    initial.emit("message", acknowledgement);
    assert.equal(successes.mock.callCount(), 0);
    assert.equal(pusher.channel(channel).subscriptionPending, true);

    t.mock.timers.tick(3_000);
    retry.emit("message", {...acknowledgement, channel: healthy});
    assert.equal(pusher.channel(healthy).subscribed, true);
    t.mock.timers.tick(7_000);
    assert.deepEqual(errors, [timeout, timeout]);
    assert.equal(retry.close.mock.callCount(), 0);
    assert.equal(connect.mock.callCount(), 1);

    peers.forEach((peer, index) => {
        assert.deepEqual(peerErrors[index].mock.calls.map(call => call.arguments), [[timeout]]);
        retry.emit("message", {...acknowledgement, channel: peer});
        assert.equal(pusher.channel(peer).subscribed, false);
    });
    retry.emit("message", acknowledgement);
    assert.equal(successes.mock.callCount(), 0);
    assert.equal(pusher.channel(channel).subscribed, false);
    const payload = {channelName: channel, eventName: "client-message", data: "expired"};
    source.send(payload);
    assert.deepEqual(sendErrors, [{payload, reason: "subscription-error", cause: timeout}]);
    const emitHealthy = data => retry.emit("message", {channel: healthy, event: "message", data});
    emitHealthy("first");
    t.mock.timers.tick(60_000);
    emitHealthy("second");
    assert.deepEqual(healthyMessages.mock.calls.map(call => call.arguments), [["first"], ["second"]]);
    assert.deepEqual(errors, [timeout, timeout]);
    assert.equal(retry.close.mock.callCount(), 0);
    assert.equal(connect.mock.callCount(), 1);
    assert.equal(retry.send_event.mock.callCount(), peers.length + 2);

    source.select(channel, "message").addListener({});
    assert.equal(retry.close.mock.callCount(), 1);
    assert.equal(connect.mock.callCount(), 2);

    const replacement = completeHandshake(t, connection, "345.678");
    assert.equal(replacement.send_event.mock.callCount(), peers.length + 1);
    retry.emit("message", acknowledgement);
    assert.equal(successes.mock.callCount(), 0);
    replacement.emit("message", acknowledgement);
    peers.forEach(peer => replacement.emit("message", {...acknowledgement, channel: peer}));
    replacement.emit("message", {channel, event: "message", data: "hello"});
    t.mock.timers.tick(3_000);
    replacement.emit("message", {...acknowledgement, channel: healthy});
    t.mock.timers.tick(10_000);
    assert.equal(successes.mock.callCount(), 1);
    assert.deepEqual(messages.mock.calls.map(call => call.arguments), [["hello"]]);
    assert.equal(pusher.channel(channel).subscribed, true);
    assert.deepEqual(errors, [timeout, timeout]);
    assert.equal(connect.mock.callCount(), 2);
});

test("shares one reconnect when a timeout listener retries another expired channel", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    t.mock.method(Pusher.prototype, "connect", () => {});
    const source = makePusherDriver("test-key", {cluster: "test"})(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    const {connection} = pusher;
    const connect = t.mock.method(pusher, "connect", () => connection.updateState("connecting"));
    const disconnect = t.mock.method(pusher, "disconnect");
    completeHandshake(t, connection, "123.456");
    const first = [];
    source.selectSubscriptionState("first").addListener({next: ({status}) => first.push(status)});
    t.mock.timers.tick(10_000);
    completeHandshake(t, connection, "789.012");
    t.mock.timers.tick(10_000);
    assert.equal(first.at(-1), "failed");
    assert.equal(connect.mock.callCount(), 1);

    const second = [];
    source.selectSubscriptionState("second").addListener({next: ({status}) => {
        second.push(status);
        if (status === "failed") source.select("first", "message").addListener({});
    }});
    t.mock.timers.tick(10_000);
    assert.ok(second.includes("failed"));
    assert.equal(disconnect.mock.callCount(), 2);
    assert.equal(connect.mock.callCount(), 2);

    const replacement = completeHandshake(t, connection, "345.678");
    for (const channel of ["first", "second"]) {
        replacement.emit("message", {channel, event: "pusher_internal:subscription_succeeded", data: {}});
    }
    assert.equal(first.at(-1), "ready");
    assert.equal(second.at(-1), "ready");
});

for (const outcome of ["success", "failure"]) {
    test(`error selectors started on the second acknowledgement timeout observe only retry ${outcome}`, t => {
        t.mock.timers.enable({apis: ["setTimeout"]});
        t.mock.method(Pusher.prototype, "connect", () => {});
        const channel = "private-chat";
        const event = "pusher:subscription_error";
        const customHandler = ({socketId}, callback) => {
            if (socketId === "345.678" && outcome === "failure") return callback(new Error("denied"), null);
            callback(null, {auth: socketId});
        };
        const source = makePusherDriver("test-key", {
            cluster: "test", channelAuthorization: {customHandler},
        })(Stream.empty());
        t.after(() => source.dispose());
        const pusher = Pusher.instances.at(-1);
        const {connection} = pusher;
        t.mock.method(pusher, "connect", () => connection.updateState("connecting"));
        completeHandshake(t, connection, "123.456");
        const errors = [];
        const retryErrors = [];
        const metadataErrors = [];
        source.select(channel, event).addListener({next: error => errors.push(error)});
        source.selectSubscriptionState(channel).filter(state => state.status === "failed").drop(1).take(1)
            .addListener({next: () => {
                source.selectWithMetadata(channel, event).take(1).addListener({next: error => metadataErrors.push(error)});
                source.select(channel, event).take(1).addListener({next: error => retryErrors.push(error)});
            }});

        t.mock.timers.tick(10_000);
        completeHandshake(t, connection, "789.012");
        t.mock.timers.tick(10_000);
        const timeout = {type: "SubscriptionError", error: "Channel subscription acknowledgement timed out"};
        assert.deepEqual(errors, [timeout, timeout]);
        assert.equal(connection.state, "connecting");
        assert.deepEqual(metadataErrors, []);
        assert.deepEqual(retryErrors, []);

        const replacement = completeHandshake(t, connection, "345.678");
        if (outcome === "success") {
            replacement.emit("message", {channel, event: "pusher_internal:subscription_succeeded", data: {}});
            assert.equal(pusher.channel(channel).subscribed, true);
        }
        const expected = outcome === "success" ? [] : [{type: "AuthError", error: "denied"}];
        assert.deepEqual(errors, [timeout, timeout, ...expected]);
        assert.deepEqual(retryErrors, expected);
        assert.deepEqual(metadataErrors, expected.map(data => ({data, metadata: {}})));
    });
}

test("preserves acknowledgement recovery for a channel still authorizing during a reconnect", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    t.mock.method(Pusher.prototype, "connect", () => {});
    const channel = "private-chat";
    const authorization = t.mock.fn();
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {customHandler: authorization},
    })(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    const {connection} = pusher;
    const connect = t.mock.method(pusher, "connect", () => connection.updateState("connecting"));
    const initial = completeHandshake(t, connection, "123.456");
    const first = "public-chat";
    source.select(first, "message").addListener({});
    t.mock.timers.tick(1_000);
    const errors = t.mock.fn();
    source.select(channel, "pusher:subscription_error").addListener({next: errors});
    assert.equal(authorization.mock.callCount(), 1);
    assert.equal(initial.send_event.mock.callCount(), 1);

    t.mock.timers.tick(9_000);
    assert.equal(initial.close.mock.callCount(), 1);
    assert.equal(connect.mock.callCount(), 1);
    assert.equal(errors.mock.callCount(), 0);

    const acknowledge = (transport, name) =>
        transport.emit("message", {channel: name, event: "pusher_internal:subscription_succeeded", data: {}});
    const subscribe = (transport, socketId, attempt) => {
        assert.equal(authorization.mock.callCount(), attempt + 1);
        const [params, complete] = authorization.mock.calls[attempt].arguments;
        assert.deepEqual(params, {channelName: channel, socketId});
        complete(null, {auth: socketId});
        assert.deepEqual(transport.send_event.mock.calls.at(-1).arguments, [
            "pusher:subscribe", {auth: socketId, channel, channel_data: undefined}, undefined,
        ]);
    };
    const retry = completeHandshake(t, connection, "789.012");
    acknowledge(retry, first);
    subscribe(retry, "789.012", 1);
    t.mock.timers.tick(10_000);
    assert.deepEqual(errors.mock.calls.map(call => call.arguments), [
        [{type: "SubscriptionError", error: "Channel subscription acknowledgement timed out"}],
    ]);
    assert.equal(retry.close.mock.callCount(), 1);
    assert.equal(connect.mock.callCount(), 2);

    const replacement = completeHandshake(t, connection, "345.678");
    acknowledge(replacement, first);
    subscribe(replacement, "345.678", 2);
    acknowledge(replacement, channel);
    t.mock.timers.tick(10_000);
    assert.equal(pusher.channel(channel).subscribed, true);
    assert.equal(errors.mock.callCount(), 1);
    assert.equal(connect.mock.callCount(), 2);
});

test("keeps a replacement send queued when a timeout observer retries the subscription", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    t.mock.method(Pusher.prototype, "connect", () => {});
    const auth = "test";
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {customHandler: (_, callback) => callback(null, {auth})},
    })(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    const {connection} = pusher;
    t.mock.method(pusher, "connect", () => connection.updateState("connecting"));
    const channelName = "private-chat";
    const subscriptionError = "pusher:subscription_error";
    const original = {channelName, eventName: "client-message", data: "original"};
    const replacement = {...original, data: "replacement"};
    const errors = [];
    const metadataErrors = [];
    const sendErrors = [];
    const retryErrors = [];

    completeHandshake(t, connection, "123.456");
    source.select(channelName, subscriptionError).addListener({next: error => errors.push(error)});
    source.selectWithMetadata(channelName, subscriptionError)
        .addListener({next: error => metadataErrors.push(error)});
    source.selectSendErrors(channelName).addListener({next: error => {
        sendErrors.push(error);
        if (error.payload.data !== original.data) return;
        source.select(channelName, subscriptionError).take(1).addListener({next: error => retryErrors.push(error)});
        source.send(replacement);
    }});
    t.mock.timers.tick(10_000);
    const timeout = {type: "SubscriptionError", error: "Channel subscription acknowledgement timed out"};
    assert.deepEqual(errors, [timeout]);
    assert.deepEqual(metadataErrors, [{data: timeout, metadata: {}}]);
    errors.length = 0;
    metadataErrors.length = 0;

    const retry = completeHandshake(t, connection, "789.012");
    source.send(original);
    t.mock.timers.tick(10_000);
    assert.equal(retry.close.mock.callCount(), 1);
    assert.equal(connection.state, "connecting");
    assert.deepEqual(retry.send_event.mock.calls.map(call => call.arguments), [
        ["pusher:subscribe", {auth, channel: channelName, channel_data: undefined}, undefined],
    ]);

    const fresh = completeHandshake(t, connection, "345.678");
    assert.deepEqual(fresh.send_event.mock.calls.map(call => call.arguments), [
        ["pusher:subscribe", {auth, channel: channelName, channel_data: undefined}, undefined],
    ]);
    fresh.emit("message", {channel: channelName, event: "pusher_internal:subscription_succeeded", data: {}});
    assert.deepEqual(fresh.send_event.mock.calls[1]?.arguments, [
        replacement.eventName, replacement.data, channelName,
    ]);
    assert.equal(fresh.send_event.mock.callCount(), 2);
    assert.deepEqual(retryErrors, []);
    assert.deepEqual(sendErrors, [{payload: original, reason: "subscription-error", cause: timeout}]);
    assert.deepEqual(errors, [timeout]);
    assert.deepEqual(metadataErrors, [{data: timeout, metadata: {}}]);
});

test("queues sends during reconnect after authorization failed on the closed transport", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    t.mock.method(Pusher.prototype, "connect", () => {});
    const customHandler = ({socketId}, callback) => {
        if (socketId === "123.456") callback(new Error("Denied"), null);
        else callback(null, {auth: "test"});
    };
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {customHandler},
    })(Stream.never());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    const {connection} = pusher;
    t.mock.method(connection, "connect", () => connection.updateState("connecting"));
    const initial = completeHandshake(t, connection, "123.456");
    const channelName = "private-chat";
    const states = [];
    const errors = [];
    source.selectSubscriptionState(channelName).addListener({next: state => states.push(state)});
    source.selectSendErrors(channelName).addListener({next: error => errors.push(error)});
    const trigger = t.mock.method(pusher.channel(channelName), "trigger");
    const rejected = {channelName, eventName: "client-message", data: "rejected"};
    const cause = {type: "AuthError", error: "Denied"};
    assert.deepEqual(states.at(-1), {status: "failed", cause});
    source.send(rejected);
    assert.deepEqual(errors, [{payload: rejected, reason: "subscription-error", cause}]);

    initial.emit("closed");
    assert.equal(connection.state, "connected");
    assert.equal(connection.connection, null);
    assert.deepEqual(states.at(-1), {status: "joining"});
    const queued = {...rejected, data: "queued"};
    source.send(queued);
    assert.equal(errors.length, 1);

    t.mock.timers.tick(1_000);
    const replacement = completeHandshake(t, connection, "789.012");
    assert.equal(trigger.mock.callCount(), 0);
    replacement.emit("message", {channel: channelName, event: "pusher_internal:subscription_succeeded", data: {}});
    assert.deepEqual(states.at(-1), {status: "ready"});
    assert.deepEqual(trigger.mock.calls.map(call => call.arguments), [[queued.eventName, queued.data]]);
    assert.equal(errors.length, 1);
});

for (const event of ["closed", "connecting", "disconnected"]) {
    test(`${event} cancels both deadlines and invalidates readiness before notifying reset observers`, t => {
        t.mock.timers.enable({apis: ["setTimeout"]});
        t.mock.method(Pusher.prototype, "connect", () => {});
        const source = makePusherDriver("test-key", {
            cluster: "test",
            channelAuthorization: {customHandler: (_, callback) => callback(null, {auth: "test"})},
        })(Stream.never());
        t.after(() => source.dispose());
        const {connection} = Pusher.instances.at(-1);
        const transport = completeHandshake(t, connection, "123.456");
        const states = [];
        source.selectSubscriptionState("chat").addListener({next: state => states.push(state.status)});
        transport.emit("message", {channel: "chat", event: "pusher_internal:subscription_succeeded", data: {}});
        assert.equal(states.at(-1), "ready");

        const scheduled = t.mock.method(globalThis, "setTimeout");
        const cancelled = t.mock.method(globalThis, "clearTimeout");
        source.select("private-pending", "message").addListener({});
        source.send({channelName: "private-pending", eventName: "client-message", data: "queued"});
        const deadlines = [10_000, 20_000].map(ms =>
            scheduled.mock.calls.findLast(call => call.arguments[1] === ms).result
        );
        const isCancelled = timer => cancelled.mock.calls.some(call => call.arguments[0] === timer);
        assert.deepEqual(deadlines.map(isCancelled), [false, false]);
        const resets = [];
        source.selectChannelResets().addListener({
            next: () => resets.push({status: states.at(-1), cancelled: deadlines.map(isCancelled)}),
        });

        if (event === "closed") transport.emit(event);
        else connection.updateState(event);
        assert.deepEqual(resets, [{status: "joining", cancelled: [true, true]}]);
    });
}

test("transport closure cancels the pending acknowledgement deadline before reconnecting", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    t.mock.method(Pusher.prototype, "connect", () => {});
    const failures = t.mock.fn();
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {customHandler: (_, callback) => callback(null, {auth: "test"})},
    }, failures)(Stream.never());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    const disconnect = t.mock.method(pusher, "disconnect");
    const {connection} = pusher;
    t.mock.method(connection, "connect", () => connection.updateState("connecting"));
    const initial = completeHandshake(t, connection, "123.456");
    const channelName = "private-chat";
    const payload = {channelName, eventName: "client-message", data: "queued"};
    const errors = t.mock.fn();
    source.select(channelName, "pusher:subscription_error").addListener({next: errors});
    const trigger = t.mock.method(pusher.channel(channelName), "trigger");

    t.mock.timers.tick(9_500);
    initial.emit("closed");
    source.send(payload);
    t.mock.timers.tick(600);
    assert.equal(failures.mock.callCount(), 0);
    assert.equal(errors.mock.callCount(), 0);
    assert.equal(disconnect.mock.callCount(), 0);

    t.mock.timers.tick(400);
    assert.equal(connection.state, "connecting");
    const replacement = completeHandshake(t, connection, "789.012");
    assert.equal(trigger.mock.callCount(), 0);
    replacement.emit("message", {channel: channelName, event: "pusher_internal:subscription_succeeded", data: {}});
    assert.deepEqual(trigger.mock.calls.map(call => call.arguments), [[payload.eventName, payload.data]]);
    assert.equal(failures.mock.callCount(), 0);
});

test("transport closure cancels the queued send deadline before reconnecting", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    t.mock.method(Pusher.prototype, "connect", () => {});
    let authorize;
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {customHandler: (_, callback) => { authorize = callback; }},
    })(Stream.never());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    const {connection} = pusher;
    t.mock.method(connection, "connect", () => connection.updateState("connecting"));
    const initial = completeHandshake(t, connection, "123.456");
    const channelName = "private-chat";
    const first = {channelName, eventName: "client-message", data: "first"};
    const second = {...first, data: "second"};
    const errors = [];
    source.select(channelName, "message").addListener({});
    source.selectSendErrors(channelName).addListener({next: error => errors.push(error)});
    const trigger = t.mock.method(pusher.channel(channelName), "trigger");

    source.send(first);
    t.mock.timers.tick(9_900);
    authorize(null, {auth: "test"});
    t.mock.timers.tick(9_600);
    initial.emit("closed");
    source.send(second);
    t.mock.timers.tick(500);
    assert.deepEqual(errors, []);

    t.mock.timers.tick(500);
    assert.equal(connection.state, "connecting");
    const replacement = completeHandshake(t, connection, "789.012");
    authorize(null, {auth: "test"});
    assert.equal(trigger.mock.callCount(), 0);
    replacement.emit("message", {channel: channelName, event: "pusher_internal:subscription_succeeded", data: {}});
    assert.deepEqual(trigger.mock.calls.map(call => call.arguments), [
        [first.eventName, first.data], [second.eventName, second.data],
    ]);
    assert.deepEqual(errors, []);
});

test("an authorization error during transport closure cannot fail a queued send", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    t.mock.method(Pusher.prototype, "connect", () => {});
    const customHandler = t.mock.fn();
    const failures = t.mock.fn();
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {customHandler},
    }, failures)(Stream.never());
    t.after(() => source.dispose());
    const {connection} = Pusher.instances.at(-1);
    const initial = completeHandshake(t, connection, "123.456");
    // Deliver the error after Pusher drops the transport but before the authorizer cancels.
    initial.once("closed", () => customHandler.mock.calls[0].arguments[1](new Error("Stale"), null));
    const channelName = "private-chat";
    const states = [];
    source.selectSubscriptionState(channelName).addListener({next: ({status}) => states.push(status)});
    source.send({channelName, eventName: "client-message", data: "queued"});

    initial.emit("closed");
    assert.deepEqual(states, ["joining"]);
    assert.equal(failures.mock.callCount(), 0);
});

test("a new private channel waits for the replacement transport before authorizing", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    t.mock.method(Pusher.prototype, "connect", () => {});
    const customHandler = t.mock.fn();
    const failures = t.mock.fn();
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {customHandler},
    }, failures)(Stream.never());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    const {connection} = pusher;
    t.mock.method(connection, "connect", () => connection.updateState("connecting"));
    completeHandshake(t, connection, "123.456").emit("closed");
    assert.equal(connection.state, "connected");
    assert.equal(connection.connection, null);

    const channelName = "private-chat";
    const payload = {channelName, eventName: "client-message", data: "queued"};
    const states = [];
    source.select(channelName, "message").addListener({});
    source.selectSubscriptionState(channelName).addListener({next: ({status}) => states.push(status)});
    const trigger = t.mock.method(pusher.channel(channelName), "trigger");
    source.send(payload);
    assert.equal(customHandler.mock.callCount(), 0);
    assert.deepEqual(states, ["joining"]);

    t.mock.timers.tick(1_000);
    assert.equal(connection.state, "connecting");
    const replacement = completeHandshake(t, connection, "789.012");
    assert.deepEqual(customHandler.mock.calls.map(call => call.arguments[0]), [
        {channelName, socketId: "789.012"},
    ]);
    customHandler.mock.calls[0].arguments[1](null, {auth: "test"});
    assert.deepEqual(states, ["joining"]);
    assert.equal(trigger.mock.callCount(), 0);
    replacement.emit("message", {channel: channelName, event: "pusher_internal:subscription_succeeded", data: {}});
    assert.deepEqual(states, ["joining", "ready"]);
    assert.deepEqual(trigger.mock.calls.map(call => call.arguments), [[payload.eventName, payload.data]]);
    assert.equal(failures.mock.callCount(), 0);
});

test("queues client events after the transport closes until the channel resubscribes", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    t.mock.method(Pusher.prototype, "connect", () => {});
    const sink = Stream.create();
    const failures = t.mock.fn();
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {customHandler: (_, callback) => callback(null, {auth: "test"})},
    }, failures)(sink);
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    const {connection} = pusher;
    t.mock.method(connection, "connect", () => connection.updateState("connecting"));
    const initial = completeHandshake(t, connection, "123.456");
    const channelName = "private-chat";
    const acknowledgement = {channel: channelName, event: "pusher_internal:subscription_succeeded", data: {}};
    const payload = {channelName, eventName: "client-message", data: "queued"};
    const errors = t.mock.fn();
    source.select(channelName, "message").addListener({});
    source.selectSendErrors(channelName).addListener({next: errors});
    const reset = t.mock.fn();
    source.selectChannelResets().addListener({next: reset});
    initial.emit("message", acknowledgement);
    assert.equal(reset.mock.callCount(), 0);
    const channel = pusher.channel(channelName);
    const trigger = t.mock.method(channel, "trigger");

    initial.emit("closed");
    assert.equal(connection.connection, null);
    assert.equal(reset.mock.callCount(), 1);
    assert.equal(initial.listenerCount("closed"), 0);
    assert.equal(connection.state, "connected");
    assert.equal(channel.subscribed, true);
    const readiness = [];
    Stream.merge(
        source.selectChannelResets().mapTo(false),
        source.selectSubscriptionState(channelName).map(({status}) => status === "ready")
    ).addListener({next: ready => readiness.push(ready)});
    assert.deepEqual(readiness, [false]);
    sink.shamefullySendNext(payload);
    assert.equal(trigger.mock.callCount(), 0);
    assert.equal(errors.mock.callCount(), 0);
    assert.equal(failures.mock.callCount(), 0);

    t.mock.timers.tick(1_000);
    assert.equal(connection.state, "connecting");
    const replacement = completeHandshake(t, connection, "789.012");
    assert.equal(trigger.mock.callCount(), 0);
    assert.ok(readiness.every(ready => !ready));
    replacement.emit("message", acknowledgement);
    replacement.emit("message", acknowledgement);
    assert.deepEqual(readiness.filter(Boolean), [true]);
    assert.deepEqual(trigger.mock.calls.map(call => call.arguments), [[payload.eventName, payload.data]]);
    assert.deepEqual(replacement.send_event.mock.calls.slice(1).map(call => call.arguments), [
        [payload.eventName, payload.data, channelName],
    ]);
    assert.equal(errors.mock.callCount(), 0);
    assert.equal(failures.mock.callCount(), 0);

    replacement.send_event.mock.mockImplementation(() => false);
    const rejected = {...payload, data: "rejected"};
    sink.shamefullySendNext(rejected);
    const failure = {payload: rejected, reason: "trigger-rejected"};
    assert.deepEqual(errors.mock.calls.map(call => call.arguments), [[failure]]);
    assert.deepEqual(failures.mock.calls.map(call => call.arguments), [[failure]]);

    assert.equal(reset.mock.callCount(), 2);
    initial.emit("closed");
    assert.equal(reset.mock.callCount(), 2);
    replacement.emit("closed");
    assert.equal(reset.mock.callCount(), 3);
});

test("transport closure invalidates subscription state without a channel reset listener", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    t.mock.method(Pusher.prototype, "connect", () => {});
    const source = makePusherDriver("test-key", {cluster: "test"})(Stream.never());
    t.after(() => source.dispose());
    const {connection} = Pusher.instances.at(-1);
    const transport = completeHandshake(t, connection, "123.456");
    const channelName = "chat";
    const states = [];
    const state$ = source.selectSubscriptionState(channelName);
    state$.addListener({next: ({status}) => states.push(status)});
    transport.emit("message", {channel: channelName, event: "pusher_internal:subscription_succeeded", data: {}});
    assert.deepEqual(states, ["joining", "ready"]);

    transport.emit("closed");
    const late = t.mock.fn();
    state$.addListener({next: late});
    assert.equal(connection.state, "connected");
    assert.deepEqual(states, ["joining", "ready", "joining"]);
    assert.deepEqual(late.mock.calls.map(call => call.arguments), [[{status: "joining"}]]);
});

function mockTeardownTimers(t) {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const mockTimeout = globalThis.setTimeout;
    // xstream omits the delay when scheduling producer teardown.
    t.mock.method(globalThis, "setTimeout", (callback, timeout = 0, ...args) =>
        mockTimeout(callback, timeout, ...args));
}

test("expired presence subscriptions suppress membership changes until a fresh subscription succeeds", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    t.mock.method(Pusher.prototype, "connect", () => {});
    const auth = {auth: "test", channel_data: JSON.stringify({user_id: "alice"})};
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {customHandler: (_, callback) => callback(null, auth)},
    })(Stream.never());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    const {connection} = pusher;
    t.mock.method(pusher, "connect", () => connection.updateState("connecting"));
    completeHandshake(t, connection, "123.456");

    const channel = "presence-room";
    const states = [];
    const rosters = [];
    source.selectSubscriptionState(channel).addListener({next: ({status}) => states.push(status)});
    source.selectMembers(channel).addListener({next: members => rosters.push(members)});
    const changes = [
        source.selectMemberAdded(channel),
        source.selectMemberRemoved(channel),
        source.select(channel, "pusher:member_added"),
        source.select(channel, "pusher:member_removed"),
        source.selectWithMetadata(channel, "pusher:member_added"),
        source.selectWithMetadata(channel, "pusher:member_removed"),
    ].map(stream => {
        const values = [];
        stream.addListener({next: value => values.push(value)});
        return values;
    });

    const sendMembership = transport => {
        const send = (event, data) => transport.emit("message", {channel, event: `pusher_internal:${event}`, data});
        send("subscription_succeeded", {presence: {hash: {alice: "Alice"}, count: 1}});
        send("member_added", {user_id: "bob", user_info: "Bob"});
        send("member_removed", {user_id: "bob"});
    };
    t.mock.timers.tick(10_000);
    const retry = completeHandshake(t, connection, "789.012");
    t.mock.timers.tick(10_000);
    rosters.length = 0;
    sendMembership(retry);
    assert.equal(states.at(-1), "failed");
    assert.deepEqual(rosters, []);
    assert.deepEqual(changes, [[], [], [], [], [], []]);

    source.select(channel, "message").addListener({});
    rosters.length = 0;
    sendMembership(completeHandshake(t, connection, "345.678"));
    const alice = {id: "alice", info: "Alice"};
    const bob = {id: "bob", info: "Bob"};
    const event = {data: bob, metadata: {}};
    assert.equal(states.at(-1), "ready");
    assert.deepEqual(rosters, [[alice], [alice, bob], [alice]]);
    assert.deepEqual(changes, [[bob], [bob], [bob], [bob], [event], [event]]);
});

test("expired encrypted subscriptions ignore key refreshes until a fresh subscription succeeds", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    t.mock.method(Pusher.prototype, "connect", () => {});
    const nacl = require("tweetnacl");
    const channel = "private-encrypted-room";
    const initialKey = Buffer.alloc(32);
    const replacementKey = Buffer.alloc(32, 1);
    let key = initialKey;
    const authorize = t.mock.fn((_, callback) => callback(null, {auth: "test", shared_secret: key.toString("base64")}));
    const source = makePusherDriver("test-key", {
        cluster: "test",
        nacl,
        channelAuthorization: {customHandler: authorize},
    })(Stream.never());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    const {connection} = pusher;
    t.mock.method(pusher, "connect", () => connection.updateState("connecting"));
    completeHandshake(t, connection, "123.456");

    const states = [];
    const messages = [];
    const errors = t.mock.fn();
    source.selectSubscriptionState(channel).addListener({next: ({status}) => states.push(status)});
    source.select(channel, "pusher:subscription_error").addListener({next: errors});
    source.select(channel, "message").addListener({next: message => messages.push(message)});
    t.mock.timers.tick(10_000);
    const retry = completeHandshake(t, connection, "789.012");
    t.mock.timers.tick(10_000);
    assert.equal(states.at(-1), "failed");
    const expiredStates = [...states];

    const acknowledgement = {channel, event: "pusher_internal:subscription_succeeded", data: {}};
    retry.emit("message", acknowledgement);
    key = replacementKey;
    emitEncryptedMessage(retry, nacl, channel, replacementKey, "late");
    t.mock.timers.tick(10_000);
    assert.equal(authorize.mock.callCount(), 2);
    assert.deepEqual(states, expiredStates);
    assert.equal(errors.mock.callCount(), 2);
    assert.deepEqual(messages, []);

    key = initialKey;
    source.select(channel, "another-event").addListener({});
    const fresh = completeHandshake(t, connection, "345.678");
    fresh.emit("message", acknowledgement);
    key = replacementKey;
    emitEncryptedMessage(fresh, nacl, channel, replacementKey, "fresh");
    assert.equal(authorize.mock.callCount(), 4);
    assert.equal(states.at(-1), "ready");
    assert.deepEqual(messages, ["fresh"]);
});

for (const outcome of ["acknowledged before removal", "acknowledged after removal", "resumed before acknowledgement"]) {
    test(`handles an expired retry (${outcome})`, (t) => {
        mockTeardownTimers(t);
        t.mock.method(Pusher.prototype, "connect", () => {});
        const source = makePusherDriver("test-key", {
            cluster: "test",
            channelAuthorization: {customHandler: (_, callback) => callback(null, {auth: "test"})},
        })(Stream.empty());
        t.after(() => source.dispose());
        const pusher = Pusher.instances.at(-1);
        const {connection} = pusher;
        const connect = t.mock.method(pusher, "connect", () => connection.updateState("connecting"));
        completeHandshake(t, connection, "123.456");
        const channel = "private-abandoned";
        const subscription = source.select(channel, "message").subscribe({});
        const successes = t.mock.fn();
        pusher.channel(channel).bind("pusher:subscription_succeeded", successes);
        t.mock.timers.tick(10_000);
        assert.equal(connect.mock.callCount(), 1);

        const retry = completeHandshake(t, connection, "789.012");
        source.select("working", "message").addListener({});
        const acknowledge = name =>
            retry.emit("message", {channel: name, event: "pusher_internal:subscription_succeeded", data: {}});
        acknowledge("working");
        t.mock.timers.tick(10_000);
        if (outcome === "acknowledged before removal") {
            acknowledge(channel);
            assert.equal(pusher.channel(channel).subscribed, false);
        }

        subscription.unsubscribe();
        t.mock.timers.tick(0);
        if (outcome === "resumed before acknowledgement") {
            assert.equal(pusher.channel(channel).subscriptionCancelled, true);
            assert.equal(retry.close.mock.callCount(), 0);
            assert.equal(pusher.channel("working").subscribed, true);
            source.select(channel, "message").addListener({});
            assert.equal(retry.close.mock.callCount(), 1);
            assert.equal(connect.mock.callCount(), 2);
            assert.equal(pusher.channel("working").subscribed, false);
            return;
        }
        if (outcome === "acknowledged after removal") {
            assert.equal(pusher.channel(channel).subscriptionCancelled, true);
            acknowledge(channel);
        }

        assert.equal(successes.mock.callCount(), 0);
        assert.equal(pusher.channel(channel), undefined);
        assert.deepEqual(retry.send_event.mock.calls.slice(2).map(call => call.arguments), [
            ["pusher:unsubscribe", {channel}, undefined],
        ]);
        assert.equal(pusher.channel("working").subscribed, true);
        assert.equal(retry.close.mock.callCount(), 0);
        assert.equal(connect.mock.callCount(), 1);
    });
}

test("abandoning 32 stalled authorizations releases the channels without rotating the socket", (t) => {
    mockTeardownTimers(t);
    const requests = mockAuthorizationRequests(t);
    const connect = t.mock.method(Pusher.prototype, "connect", () => {});
    const source = makePusherDriver("test-key", {cluster: "test"})(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    const transport = completeHandshake(t, pusher.connection, "123.456");
    const messages = t.mock.fn();
    source.select("working", "message").addListener({next: messages});
    transport.emit("message", {channel: "working", event: "pusher_internal:subscription_succeeded", data: {}});
    const initialConnects = connect.mock.callCount();

    Array.from({length: 32}).forEach((_, index) => {
        const name = `private-room-${index}`;
        source.select(name, "message").subscribe({}).unsubscribe();
        t.mock.timers.tick(0);
        assert.equal(pusher.channel(name), undefined);
        assert.equal(requests[index].abort.mock.callCount(), 1);
    });
    assert.equal(requests.length, 32);
    assert.deepEqual(pusher.allChannels().map(({name}) => name), ["working"]);
    assert.equal(transport.close.mock.callCount(), 0);
    assert.equal(connect.mock.callCount(), initialConnects);
    assert.equal(pusher.channel("working").subscribed, true);
    transport.emit("message", {channel: "working", event: "message", data: "still connected"});
    assert.deepEqual(messages.mock.calls.map(call => call.arguments), [["still connected"]]);

    const channel = "private-room-0";
    source.select(channel, "pusher:subscription_error").addListener({next: assert.fail});
    assert.equal(requests.length, 33);
    finishAuthorization(requests[0], {auth: "obsolete"});
    assert.equal(transport.send_event.mock.callCount(), 1);
    finishAuthorization(requests[32], {auth: "replacement"});
    assert.deepEqual(transport.send_event.mock.calls[1].arguments, [
        "pusher:subscribe", {auth: "replacement", channel, channel_data: undefined}, undefined,
    ]);
});

test("active listeners and queued sends each keep their initial authorization alive", (t) => {
    mockTeardownTimers(t);
    const requests = mockAuthorizationRequests(t);
    t.mock.method(Pusher.prototype, "connect", () => {});
    const sink = Stream.create();
    const source = makePusherDriver("test-key", {cluster: "test"})(sink);
    t.after(() => source.dispose());
    const transport = completeHandshake(t, Pusher.instances.at(-1).connection, "123.456");
    const channel = "private-room";
    const first = source.select(channel, "message").subscribe({});
    const second = source.select(channel, "other").subscribe({});
    first.unsubscribe();
    t.mock.timers.tick(0);
    assert.equal(requests[0].abort.mock.callCount(), 0);

    sink.shamefullySendNext({channelName: channel, eventName: "client-message", data: "queued"});
    second.unsubscribe();
    t.mock.timers.tick(0);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].abort.mock.callCount(), 0);
    finishAuthorization(requests[0], {auth: "test"});
    transport.emit("message", {channel, event: "pusher_internal:subscription_succeeded", data: {}});
    assert.deepEqual(transport.send_event.mock.calls[1].arguments, ["client-message", "queued", channel]);
});

for (const outcome of ["resume", "late acknowledgement", "churn"]) {
    test(`an abandoned acknowledgement timeout keeps the socket open (${outcome})`, (t) => {
        mockTeardownTimers(t);
        t.mock.method(Pusher.prototype, "connect", () => {});
        const source = makePusherDriver("test-key", {
            cluster: "test",
            channelAuthorization: {customHandler: (_, callback) => callback(null, {auth: "test"})},
        })(Stream.empty());
        t.after(() => source.dispose());
        const pusher = Pusher.instances.at(-1);
        const {connection} = pusher;
        const connect = t.mock.method(pusher, "connect", () => connection.updateState("connecting"));
        const initial = completeHandshake(t, connection, "123.456");
        const acknowledge = channel =>
            initial.emit("message", {channel, event: "pusher_internal:subscription_succeeded", data: {}});
        const messages = t.mock.fn();
        source.select("working", "message").addListener({next: messages});
        acknowledge("working");

        const channel = "private-abandoned";
        const subscription = source.select(channel, "message").subscribe({});
        assert.equal(initial.send_event.mock.calls[1].arguments[0], "pusher:subscribe");
        subscription.unsubscribe();
        t.mock.timers.tick(0);
        const abandoned = pusher.channel(channel);
        assert.equal(abandoned.subscriptionPending, true);
        assert.equal(abandoned.subscriptionCancelled, true);

        t.mock.timers.tick(10_000);
        assert.equal(initial.close.mock.callCount(), 0);
        assert.equal(connect.mock.callCount(), 0);
        assert.equal(connection.state, "connected");
        assert.equal(pusher.channel("working").subscribed, true);
        initial.emit("message", {channel: "working", event: "message", data: "still connected"});
        assert.deepEqual(messages.mock.calls.map(call => call.arguments), [["still connected"]]);

        if (outcome === "resume") {
            source.select(channel, "message").addListener({});
            assert.equal(pusher.channel(channel), abandoned);
            assert.equal(abandoned.subscriptionCancelled, false);
            assert.equal(initial.send_event.mock.callCount(), 2);
            t.mock.timers.tick(10_000);
            assert.equal(initial.close.mock.callCount(), 1);
            assert.equal(connect.mock.callCount(), 1);
        } else if (outcome === "late acknowledgement") {
            acknowledge(channel);
            assert.equal(pusher.channel(channel), undefined);
            assert.deepEqual(initial.send_event.mock.calls[2].arguments, [
                "pusher:unsubscribe", {channel}, undefined,
            ]);
            assert.equal(initial.close.mock.callCount(), 0);
        } else {
            const abandon = name => {
                const subscription = source.select(name, "message").subscribe({});
                subscription.unsubscribe();
                t.mock.timers.tick(0);
            };
            abandon("private-acknowledged");
            acknowledge("private-acknowledged");
            assert.equal(pusher.channel("private-acknowledged"), undefined);

            // Include the first expired channel in the batch that fills the socket's budget.
            Array.from({length: 30}, (_, index) => abandon(`private-room-${index}`));
            t.mock.timers.tick(10_000);
            assert.equal(initial.close.mock.callCount(), 0);
            assert.equal(pusher.allChannels().length, 32);

            abandon("private-room-30");
            t.mock.timers.tick(10_000);
            assert.deepEqual(pusher.allChannels().map(({name}) => name), ["working"]);
            assert.equal(initial.close.mock.callCount(), 1);
            assert.equal(connect.mock.callCount(), 1);

            const successes = t.mock.fn();
            source.select(channel, "pusher:subscription_succeeded").addListener({next: successes});
            const replacement = completeHandshake(t, connection, "789.012");
            const acknowledgement = {channel, event: "pusher_internal:subscription_succeeded", data: {}};
            initial.emit("message", acknowledgement);
            assert.equal(successes.mock.callCount(), 0);
            assert.equal(pusher.channel(channel).subscriptionPending, true);
            replacement.emit("message", acknowledgement);
            replacement.emit("message", {...acknowledgement, channel: "working"});
            replacement.emit("message", {channel: "working", event: "message", data: "reconnected"});
            assert.equal(successes.mock.callCount(), 1);
            assert.equal(pusher.channel(channel).subscribed, true);
            assert.deepEqual(messages.mock.calls.map(call => call.arguments), [["still connected"], ["reconnected"]]);
        }
    });
}

function completeHandshake(t, connection, id) {
    const transport = mockConnection(t, id);
    connection.handshakeCallbacks.connected({connection: transport, activityTimeout: 120_000});
    return transport;
}

function mockConnection(t, id) {
    const transport = new EventEmitter();
    return Object.assign(transport, {
        id,
        bind: transport.on,
        unbind: transport.off,
        close: t.mock.fn(),
        handlesActivityChecks: () => true,
        send_event: t.mock.fn(() => true),
    });
}

for (const outcome of ["success", "close"]) {
    test(`concurrent authorizations share one transport listener through ${outcome}`, (t) => {
        t.mock.timers.enable({apis: ["setTimeout"]});
        const requests = mockAuthorizationRequests(t);
        t.mock.method(Pusher.prototype, "connect", () => {});
        const source = makePusherDriver("test-key", {cluster: "test"})(Stream.empty());
        t.after(() => source.dispose());
        const pusher = Pusher.instances.at(-1);
        const {connection} = pusher;
        const transport = new EventEmitter();
        transport.bind = t.mock.fn(transport.on);
        transport.unbind = t.mock.fn(transport.off);
        transport.close = () => transport.emit("closed");
        connection.state = "connected";
        connection.socket_id = "123.456";
        connection.connection = transport;
        const sendEvent = t.mock.method(pusher, "send_event", () => true);
        const channels = ["private-first", "private-second", "private-third"];
        channels.forEach(channel =>
            source.select(channel, "pusher:subscription_error").addListener({next: assert.fail})
        );

        assert.equal(requests.length, channels.length);
        assert.equal(transport.bind.mock.callCount(), 1);
        assert.equal(transport.listenerCount("closed"), 1);
        const finish = xhr => finishAuthorization(xhr, {auth: "test-key:signature"});
        if (outcome === "success") {
            requests.slice(0, -1).forEach(finish);
            assert.equal(transport.unbind.mock.callCount(), 0);
            assert.equal(transport.listenerCount("closed"), 1);
            finish(requests.at(-1));
            channels.forEach(channel =>
                connection.emit("message", {channel, event: "pusher_internal:subscription_succeeded", data: {}})
            );
        } else {
            transport.close();
            transport.close();
            requests.forEach(finish);
        }

        assert.equal(transport.listenerCount("closed"), 0);
        assert.equal(transport.unbind.mock.callCount(), 1);
        assert.deepEqual(transport.unbind.mock.calls[0].arguments, transport.bind.mock.calls[0].arguments);
        t.mock.timers.tick(10_000);
        requests.forEach(xhr => assert.equal(xhr.abort.mock.callCount(), outcome === "close" ? 1 : 0));
        assert.deepEqual(sendEvent.mock.calls.map(call => call.arguments[1].channel),
            outcome === "success" ? channels : []);
    });
}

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
            // Disconnect also clears the pending client sends.
            assert.equal(unbind.mock.calls.filter(call => call.arguments[0] === "disconnected").length, 3);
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
            attachMockTransport(connection);
            connection.emit("connected", {socket_id: connection.socket_id});
            assert.equal(requests.length, 2);
        }

        finishAuthorization(requests[0], {auth: "test-key:obsolete"});
        assert.equal(sendEvent.mock.callCount(), 0);
        assert.deepEqual(errors, []);
        if (event !== "dispose") {
            assert.equal(pusher.channel(channel).subscriptionPending, true);
            finishAuthorization(requests[1], {auth: "test-key:replacement"});
            assert.deepEqual(sendEvent.mock.calls.map(call => call.arguments), [
                ["pusher:subscribe", {auth: "test-key:replacement", channel, channel_data: undefined}],
            ]);
            assert.equal(requests[1].abort.mock.callCount(), 0);
            connection.emit("message", {channel, event: "pusher_internal:subscription_succeeded", data: {}});
        }

        t.mock.timers.tick(10_000);
        assert.equal(requests[0].abort.mock.callCount(), 1);
        assert.deepEqual(errors, []);
    });
}

for (const provider of ["paramsProvider", "headersProvider"]) {
    test(`disposal in AJAX channel authorization ${provider} cancels the request`, t => {
        t.mock.timers.enable({apis: ["setTimeout"]});
        const requests = mockAuthorizationRequests(t);
        t.mock.method(Pusher.prototype, "connect", () => {});
        const dispose = t.mock.fn(() => {
            source.dispose();
            return {};
        });
        const source = makePusherDriver("test-key", {
            cluster: "test",
            channelAuthorization: {transport: "ajax", [provider]: dispose},
        })(Stream.empty());
        const pusher = Pusher.instances.at(-1);
        completeHandshake(t, pusher.connection, "123.456");
        const callback = t.mock.fn();

        pusher.config.channelAuthorizer({channelName: "private-chat", socketId: "123.456"}, callback);

        assert.equal(dispose.mock.callCount(), 1);
        assert.equal(requests.length, provider === "paramsProvider" ? 0 : 1);
        if (requests.length) finishAuthorization(requests[0], {auth: "test-key:obsolete"});
        t.mock.timers.tick(10_000);
        if (requests.length) assert.equal(requests[0].abort.mock.callCount(), 1);
        assert.equal(callback.mock.callCount(), 0);
    });
}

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

[
    ["malformed channel_data", {auth: "test-key:test-signature", channel_data: "{"}, "Invalid presence authorization channel_data"],
    ["an array containing valid channel_data JSON", {auth: "test-key:test-signature", channel_data: ['{"user_id":"alice"}']}, "Invalid presence authorization channel_data"],
    ["channel_data that decodes to null", {auth: "test-key:test-signature", channel_data: "null"}, "Invalid presence authorization channel_data"],
    ["a missing user_id", {auth: "test-key:test-signature", channel_data: "{}"}, "Invalid presence authorization channel_data"],
    ["a boolean user_id", {auth: "test-key:test-signature", channel_data: '{"user_id":true}'}, "Invalid presence authorization channel_data"],
    ["a numeric user_id but no auth", {channel_data: '{"user_id":0}'}, "Channel authorization response must contain an auth string"],
    ["a null response", null, "Invalid presence authorization response"],
    ["an auth-only response without sign-in", {auth: "test-key:test-signature"}, "Presence authorization requires channel_data or an authenticated user"],
].forEach(([scenario, response, message]) => {
    test(`presence authorization with ${scenario} emits one error and allows a retry on the same socket`, t =>
        assertPresenceAuthorizationRetry(t, response, message)
    );
});

test("configuring userAuthentication alone does not start sign-in for an auth-only presence response", async t => {
    const authenticate = t.mock.fn();
    await assertPresenceAuthorizationRetry(
        t,
        {auth: "test-key:test-signature"},
        "Presence authorization requires channel_data or an authenticated user",
        {userAuthentication: {customHandler: authenticate}}
    );
    assert.equal(authenticate.mock.callCount(), 0);
});

test("an auth-only presence response emits one error when pending sign-in fails", async t => {
    const channel = "presence-room";
    const requests = mockAuthorizationRequests(t);
    const authenticate = t.mock.fn();
    t.mock.method(Pusher.prototype, "connect", () => {});
    const source = makePusherDriver("test-key", {
        cluster: "test",
        userAuthentication: {customHandler: authenticate},
    })(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    pusher.connection.socket_id = "123.456";
    const sendEvent = t.mock.method(pusher, "send_event", () => true);
    pusher.signin();

    const errors = [];
    source.select(channel, "pusher:subscription_error").addListener({next: error => errors.push(error)});
    finishAuthorization(requests[0], {auth: "test-key:test-signature"});
    await nextTurn();
    assert.deepEqual(errors, []);

    const [, finishSignIn] = authenticate.mock.calls[0].arguments;
    finishSignIn(new Error("Sign-in denied"), null);
    await nextTurn();
    assert.deepEqual(errors, [
        {type: "AuthError", error: "Presence authorization requires channel_data or an authenticated user"},
    ]);
    assert.equal(pusher.channel(channel).subscriptionPending, false);
    assert.equal(sendEvent.mock.callCount(), 0);
});

[
    ["invalid JSON", 200, '{"auth":"signin-body-marker"', "JSON returned from user-authentication endpoint was invalid", 200],
    ["HTTP 403", 403, "", "User authentication request failed with HTTP status 403", 403],
    ["null", 200, "null", "Invalid user authentication response"],
    ["missing auth", 200, '{"user_data":"signin-body-marker"}', "Invalid user authentication response"],
    ["missing user_data", 200, '{"auth":"signin-body-marker"}', "Invalid user authentication response"],
    ["non-string auth", 200, '{"auth":42,"user_data":"signin-body-marker"}', "Invalid user authentication response"],
    ["non-string user_data", 200, '{"auth":"signin-body-marker","user_data":{}}', "Invalid user authentication response"],
].forEach(([scenario, status, responseText, message, errorStatus]) => {
    test(`AJAX sign-in settles after ${scenario} with one redacted error and no frame`, async t => {
        const endpoint = "/test/user-auth?signature=signin-endpoint-marker";
        const logs = [];
        const previousLog = Pusher.log;
        Pusher.log = message => logs.push(message);
        t.after(() => { Pusher.log = previousLog; });
        const {pusher, requests, sendEvent} = setupAjaxSignin(t, {endpoint, transport: "ajax"});
        const errors = [];
        pusher.user.bind("pusher:signin_error", error => errors.push(error));

        pusher.signin();
        const settled = t.mock.fn();
        void pusher.user.signinDonePromise.then(settled);
        assert.equal(requests.length, 1);
        assert.deepEqual(requests[0].open.mock.calls[0].arguments, ["POST", endpoint, true]);
        Object.assign(requests[0], {readyState: 4, status, responseText});
        requests[0].onreadystatechange();

        await nextTurn();
        const expected = {type: "AuthError", error: message};
        if (errorStatus !== undefined) expected.status = errorStatus;
        assert.deepEqual(errors, [expected]);
        assert.equal(settled.mock.callCount(), 1);
        assert.ok(logs.some(log => log.includes(message)));
        assert.doesNotMatch(JSON.stringify({errors, logs}), /signin-(body|endpoint)-marker/);
        assert.equal(sendEvent.mock.callCount(), 0);
    });
});

test("AJAX sign-in setup failure settles sign-in and leaves public subscriptions working", async t => {
    const requests = mockAuthorizationRequests(t);
    t.mock.method(Pusher.prototype, "connect", function () {
        this.connection.updateState("connecting");
    });
    const logs = [];
    const previousLog = Pusher.log;
    Pusher.log = message => logs.push(message);
    t.after(() => { Pusher.log = previousLog; });
    const source = makePusherDriver("test-key", {
        cluster: "test",
        userAuthentication: {
            headersProvider: () => { throw new Error("signin-header-secret"); },
        },
    })(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    const channel = "chat";
    const errors = t.mock.fn();
    const messages = t.mock.fn();
    const states = t.mock.fn();
    pusher.user.bind("pusher:signin_error", errors);
    pusher.signin();
    const settled = t.mock.fn();
    void pusher.user.signinDonePromise.then(settled);
    source.select(channel, "message").addListener({next: messages});
    source.selectSubscriptionState(channel).addListener({next: states});

    const transport = completeHandshake(t, pusher.connection, "123.456");
    assert.deepEqual(transport.send_event.mock.calls.map(call => call.arguments), [
        ["pusher:subscribe", {auth: "", channel, channel_data: undefined}, undefined],
    ]);
    transport.emit("message", {channel, event: "pusher_internal:subscription_succeeded", data: {}});
    transport.emit("message", {channel, event: "message", data: "hello"});
    await nextTurn();

    assert.deepEqual(errors.mock.calls.map(call => call.arguments), [
        [{type: "AuthError", error: "AJAX user authentication setup failed"}],
    ]);
    assert.ok(logs.some(log => log.includes("AJAX user authentication setup failed")));
    assert.doesNotMatch(JSON.stringify(logs), /signin-header-secret/);
    assert.equal(settled.mock.callCount(), 1);
    assert.equal(requests[0].send.mock.callCount(), 0);
    assert.deepEqual(states.mock.calls.map(call => call.arguments[0].status), ["joining", "ready"]);
    assert.deepEqual(messages.mock.calls.map(call => call.arguments), [["hello"]]);
});

for (const option of ["params", "paramsProvider"]) {
    test(`AJAX sign-in rejects socket_id in ${option} before creating an XHR`, t => {
        const params = {socket_id: "secret"};
        const {pusher, requests, sendEvent} = setupAjaxSignin(t, {
            [option]: option === "params" ? params : () => params,
        });
        const errors = t.mock.fn();
        pusher.user.bind("pusher:signin_error", errors);
        pusher.signin();

        assert.deepEqual(errors.mock.calls.map(call => call.arguments), [
            [{type: "AuthError", error: "Reserved user authentication parameter: socket_id"}],
        ]);
        assert.deepEqual(requests, []);
        assert.equal(sendEvent.mock.callCount(), 0);
    });
}

test("AJAX sign-in sends ordinary parameters from one provider call", t => {
    const paramsProvider = t.mock.fn(() => ({dynamic: "a&b"}));
    const {pusher, requests} = setupAjaxSignin(t, {
        params: {callback: "allowed", channel_name: "a b"},
        paramsProvider,
    });
    pusher.signin();

    assert.equal(paramsProvider.mock.callCount(), 1);
    assert.deepEqual(requests[0].send.mock.calls[0].arguments, [
        "socket_id=123.456&callback=allowed&channel_name=a%20b&dynamic=a%26b",
    ]);
});

test("each driver instance reads user authentication once and keeps its selected handler", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const requests = mockAuthorizationRequests(t);
    t.mock.method(Pusher.prototype, "connect", () => {});
    const customHandler = t.mock.fn();
    let reads = 0;
    const driver = makePusherDriver("test-key", {
        cluster: "test",
        get userAuthentication() {
            return ++reads === 2 ? {transport: "ajax", endpoint: "/signin"} : {customHandler};
        },
    });

    const customSource = driver(Stream.empty());
    t.after(() => customSource.dispose());
    const custom = Pusher.instances.at(-1);
    completeHandshake(t, custom.connection, "123.456");
    custom.signin();
    assert.equal(reads, 1);
    assert.equal(custom.config.userAuthenticator, customHandler);
    assert.equal(customHandler.mock.callCount(), 1);
    assert.equal(requests.length, 0);

    const ajaxSource = driver(Stream.empty());
    t.after(() => ajaxSource.dispose());
    const ajax = Pusher.instances.at(-1);
    completeHandshake(t, ajax.connection, "234.567");
    const errors = [];
    ajax.user.bind("pusher:signin_error", error => errors.push(error));
    ajax.signin();
    assert.equal(reads, 2);
    assert.deepEqual(requests[0].open.mock.calls[0].arguments, ["POST", "/signin", true]);
    ajax.connection.updateState("connecting");
    assert.equal(requests[0].abort.mock.callCount(), 1);
    completeHandshake(t, ajax.connection, "345.678");
    t.mock.timers.tick(10_000);
    assert.equal(requests[1].abort.mock.callCount(), 1);
    assert.deepEqual(errors, [{type: "AuthError", error: "User authentication timed out"}]);
    assert.equal(reads, 2);
});

test("default AJAX sign-in sends the authentication response to Pusher", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const {pusher, requests, sendEvent} = setupAjaxSignin(t);
    const errors = t.mock.fn();
    pusher.user.bind("pusher:signin_error", errors);

    pusher.signin();
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].open.mock.calls[0].arguments, ["POST", "/pusher/user-auth", true]);
    assert.deepEqual(requests[0].send.mock.calls[0].arguments, ["socket_id=123.456"]);
    const data = {auth: "signin", user_data: JSON.stringify({id: "alice"})};
    finishAuthorization(requests[0], data);
    t.mock.timers.tick(10_000);
    assert.equal(requests[0].abort.mock.callCount(), 0);
    assert.deepEqual(sendEvent.mock.calls.map(call => call.arguments), [["pusher:signin", data]]);
    assert.equal(errors.mock.callCount(), 0);
});

function openDebugSocket(t) {
    const {promise: sentFrame, resolve: send} = Promise.withResolvers();
    const webSocket = {send, close() {}};
    t.mock.method(Pusher.Runtime, "createWebSocket", () => webSocket);
    const source = makePusherDriver("test-key", {
        cluster: "test",
        enabledTransports: ["ws"],
        enableStats: false,
    })(Stream.empty());
    t.after(() => source.dispose());

    webSocket.onopen();
    webSocket.onmessage({data: JSON.stringify({
        event: "pusher:connection_established",
        data: {socket_id: "123.456", activity_timeout: 120},
    })});
    return {source, webSocket, sentFrame};
}

test("with logging disabled, selectors keep receiving events after a malformed frame", t => {
    const {consoleLog} = captureDebugLogs(t, "disabled");
    const warn = t.mock.method(console, "warn", () => {});
    const {source, webSocket} = openDebugSocket(t);
    const messages = [];
    source.select("chat", "notice").addListener({next: data => messages.push(data)});
    const receive = (event, data) => webSocket.onmessage({data: JSON.stringify({channel: "chat", event, data})});

    receive("pusher_internal:subscription_succeeded", {});
    receive("notice", {text: "before"});
    webSocket.onmessage({data: '{"event":"pusher:signin_success",'});
    receive("notice", {text: "after"});

    assert.deepEqual(messages, [{text: "before"}, {text: "after"}]);
    assert.equal(consoleLog.mock.callCount(), 0);
    assert.equal(warn.mock.callCount(), 0);
});

for (const destination of ["custom logger", "console"]) {
    test(`ordinary incoming frames are parsed once with the ${destination}`, t => {
        const {logs} = captureDebugLogs(t, destination);
        const {webSocket} = openDebugSocket(t);
        const frames = ["hello", "pusher:signin_success", "\\u0061"].map(text =>
            JSON.stringify({channel: "chat", event: "notice", data: {text}})
        );
        const parse = t.mock.method(JSON, "parse");
        frames.forEach(data => webSocket.onmessage({data}));
        const parsedFrames = parse.mock.calls.map(call => call.arguments[0]).filter(value => frames.includes(value));
        assert.deepEqual(parsedFrames, frames);
        assert.equal(logs.filter(log => log.includes("Event recd") && log.includes("notice")).length, frames.length);
    });

    test(`malformed sign-in diagnostics redact profiles in the ${destination}`, t => {
        const {logs, consoleLog} = captureDebugLogs(t, destination);
        const warn = t.mock.method(console, "warn", () => {});
        const error = t.mock.method(console, "error", () => {});
        const {source, webSocket} = openDebugSocket(t);
        const messages = [];
        source.select("chat", "notice").addListener({next: data => messages.push(data)});
        const receive = frame => webSocket.onmessage({data: JSON.stringify(frame)});
        receive({channel: "chat", event: "pusher_internal:subscription_succeeded", data: {}});

        const frame = {event: "pusher:signin_success", data: {user_data: '{"name":"signin-profile-marker"'}};
        webSocket.onmessage({data: JSON.stringify(frame).slice(0, -1)});
        receive(frame);
        for (const profile of [["signin-profile-marker"], "signin-profile-marker"]) {
            receive({event: frame.event, data: {user_data: JSON.stringify(profile)}});
        }
        receive({channel: "chat", event: "notice", data: "after"});

        assert.deepEqual(messages, ["after"]);
        const output = mock => mock.mock.calls.flatMap(call => call.arguments);
        const warnings = destination === "console" ? output(warn) : logs;
        const errors = destination === "console" ? output(error) : logs;
        assert.ok(warnings.some(message => message.includes("MessageParseError")));
        assert.ok(errors.some(message => message.includes("Failed parsing user data after signin")));
        const missingId = "user_data doesn't contain an id";
        assert.equal(errors.filter(message => message.includes(missingId)).length, 2);
        assert.ok(output(consoleLog).every(message => !message.includes(missingId)));
        assert.doesNotMatch([...logs, ...output(consoleLog), ...output(warn), ...output(error)].join("\n"),
            /signin-profile-marker/);
    });

    test(`successful AJAX sign-in redacts sent and received credentials in the ${destination}`, {timeout: 2000},
        t => checkSigninLogs(t, "pusher:signin_success"));
    test(`escaped sign-in events redact profiles in the ${destination}`, {timeout: 2000},
        t => checkSigninLogs(t, "pusher:\\u0073ignin_success"));

    async function checkSigninLogs(t, eventName) {
        const auth = "test-key:signin-signature-marker";
        const profile = "signin-profile-marker";
        const data = {auth, user_data: JSON.stringify({id: "alice", name: profile})};
        const {logs, consoleLog} = captureDebugLogs(t, destination);

        const requests = mockAuthorizationRequests(t);
        const {webSocket, sentFrame} = openDebugSocket(t);
        const pusher = Pusher.instances.at(-1);
        pusher.signin();
        assert.equal(requests.length, 1);
        finishAuthorization(requests[0], data);

        assert.deepEqual(JSON.parse(await sentFrame), {event: "pusher:signin", data});
        webSocket.onmessage({data: JSON.stringify({
            event: "pusher:signin_success",
            data: JSON.stringify({user_data: data.user_data}),
        }).replace("pusher:signin_success", eventName)});
        await pusher.user.signinDonePromise;
        assert.deepEqual(pusher.user.user_data, {id: "alice", name: profile});

        const warn = t.mock.method(console, "warn", () => {});
        webSocket.onmessage({data: "malformed-frame\\u0061"});
        webSocket.onmessage({data: '{"event":"pusher:signin_success",'});
        const warnings = destination === "console" ? warn.mock.calls.map(call => call.arguments[0]) : logs;
        assert.equal(warnings.filter(message => message.includes("MessageParseError")).length, 2);
        assert.ok(warnings.some(message => message.includes("malformed-frame")));
        webSocket.onmessage({data: JSON.stringify({event: "notice", data: "unrelated-message"})});
        assert.ok(logs.some(log => log.includes("Event sent") && log.includes("pusher:signin")));
        assert.ok(logs.some(log => log.includes("Event recd") && log.includes("pusher:signin_success")));
        assert.ok(logs.some(log => log.includes("Event recd") && log.includes("unrelated-message")));
        assert.doesNotMatch(logs.join("\n"), /signin-(signature|profile)-marker/);
        if (destination === "custom logger") assert.equal(consoleLog.mock.callCount(), 0);
    }
}

test("stalled AJAX sign-in times out once on an open connection and ignores late success", async t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const {pusher, requests, sendEvent} = setupAjaxSignin(t);
    const errors = [];
    pusher.user.bind("pusher:signin_error", error => errors.push(error));
    pusher.signin();
    const settled = t.mock.fn();
    void pusher.user.signinDonePromise.then(settled);
    const [request] = requests;

    t.mock.timers.tick(9_999);
    assert.equal(request.abort.mock.callCount(), 0);
    assert.deepEqual(errors, []);
    t.mock.timers.tick(1);
    await nextTurn();
    assert.equal(pusher.connection.state, "connected");
    assert.equal(settled.mock.callCount(), 1);
    assert.equal(request.abort.mock.callCount(), 1);
    assert.deepEqual(errors, [{type: "AuthError", error: "User authentication timed out"}]);

    finishAuthorization(request, {auth: "late", user_data: JSON.stringify({id: "alice"})});
    assert.equal(sendEvent.mock.callCount(), 0);
    assert.equal(errors.length, 1);
});

test("closing a shared transport aborts pending channel authorization and AJAX sign-in together", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const {source, pusher, requests, sendEvent} = setupAjaxSignin(t);
    const transport = pusher.connection.connection;
    const initialListeners = transport.listenerCount("closed");
    const errors = t.mock.fn();
    pusher.user.bind("pusher:signin_error", errors);
    source.select("private-chat", "pusher:subscription_error").addListener({next: errors});
    pusher.signin();

    assert.equal(transport.listenerCount("closed"), initialListeners + 1);
    assert.deepEqual(requests.map(xhr => xhr.abort.mock.callCount()), [0, 0]);
    transport.emit("closed");
    assert.deepEqual(requests.map(xhr => xhr.abort.mock.callCount()), [1, 1]);

    finishAuthorization(requests[0], {auth: "test-key:signature"});
    finishAuthorization(requests[1], {auth: "signin", user_data: JSON.stringify({id: "alice"})});
    assert.equal(sendEvent.mock.callCount(), 0);
    assert.equal(errors.mock.callCount(), 0);
});

test("reconnecting aborts each stalled AJAX sign-in once and disposal aborts the last one", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const {source, pusher, requests, sendEvent} = setupAjaxSignin(t);
    const {connection} = pusher;
    const errors = t.mock.fn();
    pusher.user.bind("pusher:signin_error", errors);
    pusher.signin();

    for (const id of ["234.567", "345.678", "456.789"]) {
        const retired = requests.at(-1);
        connection.connection.emit("closed");
        assert.equal(retired.abort.mock.callCount(), 1);
        connection.updateState("connecting");
        completeHandshake(t, connection, id);
        assert.deepEqual(requests.at(-1).send.mock.calls[0].arguments, [`socket_id=${id}`]);
        assert.deepEqual(requests.filter(xhr => !xhr.abort.mock.callCount()), [requests.at(-1)]);
    }

    source.dispose();
    t.mock.timers.tick(10_000);
    assert.deepEqual(requests.map(xhr => xhr.abort.mock.callCount()), [1, 1, 1, 1]);
    assert.equal(errors.mock.callCount(), 0);
    assert.equal(sendEvent.mock.callCount(), 0);
});

test("replacing a transport without a close event cancels only the pending AJAX sign-in", t => {
    const {source, pusher, requests, sendEvent} = setupAjaxSignin(t);
    const {connection} = pusher;
    const errors = t.mock.fn();
    pusher.user.bind("pusher:signin_error", errors);
    const initialListeners = connection.connection.listenerCount("closed");
    pusher.signin();
    connection.updateState("connecting");
    const current = completeHandshake(t, connection, "123.456");
    assert.equal(requests[0].abort.mock.callCount(), 1);
    const data = {auth: "signin", user_data: JSON.stringify({id: "bob"})};
    finishAuthorization(requests[1], data);
    finishAuthorization(requests[0], data);
    assert.equal(current.listenerCount("closed"), initialListeners);
    source.dispose();
    assert.equal(requests[1].abort.mock.callCount(), 0);
    assert.equal(errors.mock.callCount(), 0);
    assert.deepEqual(sendEvent.mock.calls.map(call => call.arguments), [["pusher:signin", data]]);
});

test("AJAX sign-in preserves custom parameters and ignores a changed socket ID", t => {
    const {pusher, requests, sendEvent} = setupAjaxSignin(t, {
        params: {scope: "a b"},
        paramsProvider: () => ({token: "a&b"}),
    });
    const {connection} = pusher;
    const initialListeners = connection.connection.listenerCount("closed");
    pusher.signin();
    assert.deepEqual(requests[0].send.mock.calls[0].arguments, ["socket_id=123.456&scope=a%20b&token=a%26b"]);
    connection.socket_id = "789.012";
    finishAuthorization(requests[0], {auth: "signin", user_data: JSON.stringify({id: "alice"})});
    assert.equal(sendEvent.mock.callCount(), 0);
    assert.equal(connection.connection.listenerCount("closed"), initialListeners);
});

test("disposal while resolving AJAX sign-in parameters prevents the request from starting", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const paramsProvider = t.mock.fn(() => {
        source.dispose();
        return {token: "expired"};
    });
    const {source, pusher, requests, sendEvent} = setupAjaxSignin(t, {paramsProvider});
    const errors = t.mock.fn();
    pusher.user.bind("pusher:signin_error", errors);

    pusher.signin();
    t.mock.timers.tick(10_000);

    assert.equal(paramsProvider.mock.callCount(), 1);
    assert.equal(requests.length, 0);
    assert.equal(sendEvent.mock.callCount(), 0);
    assert.equal(errors.mock.callCount(), 0);
});

test("disposal during AJAX sign-in setup aborts the request once it is available", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const {source, pusher, requests, sendEvent} = setupAjaxSignin(t, {
        headersProvider: () => {
            source.dispose();
            return {};
        },
    });
    const errors = t.mock.fn();
    pusher.user.bind("pusher:signin_error", errors);
    pusher.signin();
    assert.equal(requests.length, 1);
    finishAuthorization(requests[0], {auth: "obsolete", user_data: JSON.stringify({id: "alice"})});
    t.mock.timers.tick(10_000);
    assert.equal(sendEvent.mock.callCount(), 0);
    assert.equal(requests[0].abort.mock.callCount(), 1);
    assert.equal(errors.mock.callCount(), 0);
});

for (const [scenario, status, retiredResult] of [
    ["a valid response", 200, {auth: "retired-signature", user_data: JSON.stringify({id: "alice"})}],
    ["a malformed response", 200, null],
    ["an HTTP error", 403, null],
]) {
    test(`ignores ${scenario} from a retired AJAX sign-in transport`, t => {
        t.mock.timers.enable({apis: ["setTimeout"]});
        const {pusher, requests, sendEvent} = setupAjaxSignin(t);
        sendEvent.mock.restore();
        const {connection} = pusher;
        const errors = t.mock.fn();
        pusher.user.bind("pusher:signin_error", errors);
        pusher.signin();
        assert.equal(requests.length, 1);
        assert.deepEqual(requests[0].send.mock.calls[0].arguments, ["socket_id=123.456"]);

        connection.connection.emit("closed");
        connection.updateState("connecting");
        const transport = completeHandshake(t, connection, "789.012");
        assert.equal(requests.length, 2);
        assert.deepEqual(requests[1].send.mock.calls[0].arguments, ["socket_id=789.012"]);
        const user = {id: "bob"};
        const activeResult = {auth: "active-signature", user_data: JSON.stringify(user)};
        finishAuthorization(requests[1], activeResult);
        transport.emit("message", {event: "pusher:signin_success", data: activeResult});
        const userChannel = pusher.user.serverToUserChannel;
        assert.equal(userChannel.name, "#server-to-user-bob");

        Object.assign(requests[0], {readyState: 4, status, responseText: JSON.stringify(retiredResult)});
        requests[0].onreadystatechange();

        assert.deepEqual(pusher.user.user_data, user);
        assert.equal(pusher.user.serverToUserChannel, userChannel);
        assert.equal(errors.mock.callCount(), 0);
        const signinFrames = transport.send_event.mock.calls.map(call => call.arguments)
            .filter(([event]) => event === "pusher:signin");
        assert.deepEqual(signinFrames, [["pusher:signin", activeResult, undefined]]);
    });
}

function setupAjaxSignin(t, userAuthentication) {
    const requests = mockAuthorizationRequests(t);
    t.mock.method(Pusher.prototype, "connect", () => {});
    const source = makePusherDriver("test-key", {cluster: "test", userAuthentication})(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    completeHandshake(t, pusher.connection, "123.456");
    const sendEvent = t.mock.method(pusher, "send_event", () => true);
    return {source, pusher, requests, sendEvent};
}

test("presence authorization times out while waiting for sign-in and only the retry subscribes", async t => {
    const channel = "presence-room";
    const user_data = JSON.stringify({id: "alice"});
    t.mock.timers.enable({apis: ["setTimeout"]});
    const requests = mockAuthorizationRequests(t);
    t.mock.method(Pusher.prototype, "connect", () => {});
    const source = makePusherDriver("test-key", {
        cluster: "test",
        userAuthentication: {customHandler: (_params, callback) => callback(null, {auth: "signin", user_data})},
    })(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    pusher.connection.socket_id = "123.456";
    const sendEvent = t.mock.method(pusher, "send_event", () => true);
    const presenceRequests = () => sendEvent.mock.calls.map(call => call.arguments)
        .filter(([event, data]) => event === "pusher:subscribe" && data.channel === channel);
    pusher.signin();
    assert.deepEqual(sendEvent.mock.calls[0].arguments, ["pusher:signin", {auth: "signin", user_data}]);

    const signInThen = t.mock.method(pusher.user.signinDonePromise, "then");
    const errors = [];
    source.select(channel, "pusher:subscription_error").addListener({next: error => errors.push(error)});
    t.mock.timers.tick(9_000);
    finishAuthorization(requests[0], {auth: "test-key:expired"});
    t.mock.timers.tick(999);
    assert.deepEqual(errors, []);
    assert.deepEqual(presenceRequests(), []);
    t.mock.timers.tick(1);
    assert.deepEqual(errors, [{type: "AuthError", error: "Channel authorization timed out"}]);
    assert.equal(pusher.channel(channel).subscriptionPending, false);
    assert.equal(requests[0].abort.mock.callCount(), 0);

    const timeoutError = {type: "AuthError", error: "Channel authorization timed out"};
    for (const [index, selector] of ["selectMemberAdded", "selectMemberRemoved"].entries()) {
        source[selector](channel).addListener({next() {}});
        finishAuthorization(requests[index + 1], {auth: "test-key:expired"});
        t.mock.timers.tick(10_000);
    }
    assert.deepEqual(errors, [timeoutError, timeoutError, timeoutError]);

    const rosters = [];
    source.selectMembers(channel).addListener({next: members => rosters.push(members)});
    assert.equal(requests.length, 4);
    finishAuthorization(requests[3], {auth: "test-key:retry"});
    assert.deepEqual(presenceRequests(), []);
    assert.equal(signInThen.mock.callCount(), 1);
    pusher.connection.emit("message", {event: "pusher:signin_success", data: {user_data}});
    await nextTurn();
    assert.deepEqual(presenceRequests(), [
        ["pusher:subscribe", {auth: "test-key:retry", channel, channel_data: undefined}],
    ]);
    pusher.connection.emit("message", {
        channel,
        event: "pusher_internal:subscription_succeeded",
        data: {presence: {hash: {alice: {name: "Alice"}}, count: 1}},
    });
    t.mock.timers.tick(10_000);
    assert.deepEqual(rosters, [[{id: "alice", info: {name: "Alice"}}]]);
    assert.equal(pusher.channel(channel).members.me.id, "alice");
    assert.equal(errors.length, 3);
    assert.equal(pusher.connection.state, "connected");
    source.selectMembers("presence-after-signin").addListener({next() {}});
    finishAuthorization(requests[4], {auth: "test-key:signed-in"});
    await nextTurn();
    assert.deepEqual(sendEvent.mock.calls.at(-1).arguments, [
        "pusher:subscribe",
        {auth: "test-key:signed-in", channel: "presence-after-signin", channel_data: undefined},
    ]);
});

test("presence authorization ignores mutations and duplicate responses while waiting for sign-in", async t => {
    const channel = "presence-room";
    const user_data = JSON.stringify({id: "alice"});
    const authorize = t.mock.fn();
    t.mock.method(Pusher.prototype, "connect", () => {});
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {customHandler: authorize},
        userAuthentication: {customHandler: (_params, callback) => callback(null, {auth: "signin", user_data})},
    })(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    pusher.connection.socket_id = "123.456";
    const sendEvent = t.mock.method(pusher, "send_event", () => true);
    pusher.signin();

    const errors = [];
    source.select(channel, "pusher:subscription_error").addListener({next: error => errors.push(error)});
    assert.equal(authorize.mock.callCount(), 1);
    const [, respond] = authorize.mock.calls[0].arguments;
    const response = {auth: "test-key:first"};
    respond(null, response);
    response.auth = "test-key:changed";
    response.channel_data = JSON.stringify({user_id: "bob"});
    respond(null, {auth: "test-key:duplicate", channel_data: JSON.stringify({user_id: "alice"})});
    assert.deepEqual(sendEvent.mock.calls.map(call => call.arguments), [
        ["pusher:signin", {auth: "signin", user_data}],
    ]);
    assert.deepEqual(errors, []);

    pusher.connection.emit("message", {event: "pusher:signin_success", data: {user_data}});
    await nextTurn();
    const presenceRequests = sendEvent.mock.calls.map(call => call.arguments)
        .filter(([event, data]) => event === "pusher:subscribe" && data.channel === channel);
    assert.deepEqual(presenceRequests, [
        ["pusher:subscribe", {auth: "test-key:first", channel, channel_data: undefined}],
    ]);
    assert.deepEqual(errors, []);
});

async function assertPresenceAuthorizationRetry(t, response, message, options = {}) {
    const channel = "presence-room";
    const socketId = "123.456";
    const auth = "test-key:test-signature";
    const requests = [];
    t.mock.method(Pusher.Runtime, "createXHR", () => {
        const xhr = {open() {}, setRequestHeader() {}, send() {}};
        requests.push(xhr);
        return xhr;
    });
    t.mock.method(Pusher.prototype, "connect", () => {});
    const source = makePusherDriver("test-key", {cluster: "test", ...options})(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    pusher.connection.socket_id = socketId;
    const sendEvent = t.mock.method(pusher, "send_event", () => true);
    const errors = [];
    source.select(channel, "pusher:subscription_error").addListener({next: error => errors.push(error)});

    finishAuthorization(requests[0], response);
    await nextTurn();
    const expectedErrors = [{type: "AuthError", error: message}];
    assert.deepEqual(errors, expectedErrors);
    assert.equal(pusher.channel(channel).subscriptionPending, false);
    assert.equal(sendEvent.mock.callCount(), 0);

    const rosters = [];
    source.selectMembers(channel).addListener({next: members => rosters.push(members)});
    assert.equal(requests.length, 2);
    const channel_data = JSON.stringify({user_id: "alice"});
    finishAuthorization(requests[1], {auth, channel_data});
    assert.deepEqual(sendEvent.mock.calls.map(call => call.arguments), [
        ["pusher:subscribe", {auth, channel, channel_data}],
    ]);
    pusher.connection.emit("message", {
        channel,
        event: "pusher_internal:subscription_succeeded",
        data: {presence: {hash: {alice: {name: "Alice"}}, count: 1}},
    });
    assert.deepEqual(rosters, [[{id: "alice", info: {name: "Alice"}}]]);
    assert.deepEqual(errors, expectedErrors);
    assert.equal(pusher.connection.socket_id, socketId);
}

function finishAuthorization(xhr, response) {
    Object.assign(xhr, {readyState: 4, status: 200, responseText: JSON.stringify(response)});
    xhr.onreadystatechange();
}

test("a throwing async authorization response getter fails immediately and allows a retry", async t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    t.mock.method(Pusher.prototype, "connect", () => {});
    const callbacks = [];
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {customHandler: (_, callback) => callbacks.push(callback)},
    })(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    const transport = completeHandshake(t, pusher.connection, "123.456");
    const channel = "private-test";
    const errors = [];
    source.select(channel, "pusher:subscription_error").addListener({next: error => errors.push(error)});

    await nextTurn();
    assert.doesNotThrow(() => callbacks[0](null, {
        get auth() { throw new Error("bad response"); },
    }));
    assert.deepEqual(errors, [{type: "AuthError", error: "bad response"}]);
    t.mock.timers.tick(10_000);
    assert.equal(errors.length, 1);

    source.select(channel, "message").addListener({next: assert.fail});
    callbacks[1](null, {auth: "test-signature"});
    assert.equal(transport.send_event.mock.callCount(), 1);
    transport.emit("message", {channel, event: "pusher_internal:subscription_succeeded", data: {}});
    assert.equal(pusher.channel(channel).subscribed, true);
});

test("an async authorization error with no usable toString fails queued sends and allows a retry", async t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    t.mock.method(Pusher.prototype, "connect", () => {});
    const callbacks = [];
    const sink = Stream.create();
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {customHandler: (_, callback) => callbacks.push(callback)},
    })(sink);
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    const transport = completeHandshake(t, pusher.connection, "123.456");
    const channel = "private-test";
    const payload = {channelName: channel, eventName: "client-message", data: "queued"};
    const errors = [];
    const sendErrors = [];
    const states = [];
    source.select(channel, "pusher:subscription_error").addListener({next: error => errors.push(error)});
    source.selectSendErrors(channel).addListener({next: error => sendErrors.push(error)});
    source.selectSubscriptionState(channel).addListener({next: state => states.push(state)});
    sink.shamefullySendNext(payload);

    await nextTurn();
    const denied = Object.assign(new Error("denied"), {toString: null});
    assert.doesNotThrow(() => callbacks[0](denied, null));
    const cause = {type: "AuthError", error: "denied"};
    assert.deepEqual(errors, [cause]);
    assert.deepEqual(sendErrors, [{payload, reason: "subscription-error", cause}]);
    assert.deepEqual(states, [{status: "joining"}, {status: "failed", cause}]);
    const lateStates = [];
    source.selectSubscriptionState(channel).addListener({next: state => lateStates.push(state.status)});
    assert.deepEqual(lateStates, ["failed"]);
    t.mock.timers.tick(10_000);
    assert.equal(errors.length, 1);

    source.select(channel, "message").addListener({next: assert.fail});
    callbacks[1](null, {auth: "test-signature"});
    transport.emit("message", {channel, event: "pusher_internal:subscription_succeeded", data: {}});
    assert.deepEqual(lateStates, ["failed", "joining", "ready"]);
    assert.equal(transport.send_event.mock.callCount(), 1);
});

test("custom authorization preserves the HTTP status when the SDK error cannot be stringified", t => {
    t.mock.method(Pusher.prototype, "connect", () => {});
    const requests = mockAuthorizationRequests(t);
    const customHandler = (_, callback) => {
        Pusher.Runtime.getAuthorizers().ajax(Pusher.Runtime, "", {endpoint: "/auth"}, "channel-authorization", error => {
            callback(Object.assign(error, {message: "denied", toString: null}), null);
        });
    };
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {customHandler},
    })(Stream.empty());
    t.after(() => source.dispose());
    completeHandshake(t, Pusher.instances.at(-1).connection, "123.456");
    const errors = [];
    source.select("private-test", "pusher:subscription_error").addListener({next: error => errors.push(error)});
    Object.assign(requests[0], {readyState: 4, status: 403});
    requests[0].onreadystatechange();
    assert.deepEqual(errors, [{type: "AuthError", error: "denied", status: 403}]);
});

test("automatic subscriptions continue after an authorizer throws an unstringifiable value and allow a retry", (t) => {
    t.mock.method(Pusher.prototype, "connect", () => {});
    const socketId = "123.456";
    const first = "private-first";
    const second = "private-second";
    const auth = "test-key:test-signature";
    const customHandler = t.mock.fn(({channelName}, callback) => {
        if (channelName === first && customHandler.mock.callCount() === 0) {
            throw Object.create(null);
        }
        callback(null, {auth});
    });
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {customHandler},
    })(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    const sendEvent = t.mock.method(pusher, "send_event", () => true);
    const errors = [];
    source.select(first, "pusher:subscription_error").addListener({next: error => errors.push(error)});
    source.select(second, "message").addListener({next: assert.fail});
    assert.equal(customHandler.mock.callCount(), 0);

    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    pusher.connection.socket_id = socketId;
    pusher.connection.emit("connected");

    assert.deepEqual(errors, [{type: "AuthError", error: "Channel authorization failed"}]);
    assert.equal(pusher.channel(first).subscriptionPending, false);
    assert.deepEqual(sendEvent.mock.calls.map(call => call.arguments), [
        ["pusher:subscribe", {auth, channel: second, channel_data: undefined}],
    ]);
    pusher.connection.emit("message", {channel: second, event: "pusher_internal:subscription_succeeded", data: {}});
    assert.equal(pusher.channel(second).subscribed, true);

    source.select(first, "message").addListener({next: assert.fail});
    assert.deepEqual(customHandler.mock.calls.map(call => call.arguments[0]), [
        {channelName: first, socketId},
        {channelName: second, socketId},
        {channelName: first, socketId},
    ]);
    assert.deepEqual(sendEvent.mock.calls[1].arguments, [
        "pusher:subscribe", {auth, channel: first, channel_data: undefined},
    ]);
    pusher.connection.emit("message", {channel: first, event: "pusher_internal:subscription_succeeded", data: {}});
    assert.equal(pusher.channel(first).subscribed, true);
});

test("legacy AJAX authorization forwards the endpoint, parameters, and headers", (t) => {
    const channel = "private-chat";
    const socketId = "123.456";
    const endpoint = "/legacy/pusher/auth?tenant=blue#section&channel_name=ignored";
    const xhr = {open: t.mock.fn(), setRequestHeader: t.mock.fn(), send: t.mock.fn()};
    t.mock.timers.enable({apis: ["setTimeout"]});
    t.mock.method(Pusher.Runtime, "createXHR", () => xhr);
    t.mock.method(Pusher.prototype, "connect", () => {});
    const source = makePusherDriver("test-key", {
        cluster: "test",
        authTransport: "ajax",
        authEndpoint: endpoint,
        auth: {params: {room: "a+b & c"}, headers: {"X-Test": "legacy"}},
    })(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    pusher.connection.socket_id = socketId;
    const sendEvent = t.mock.method(pusher, "send_event", () => true);
    const subscribed = t.mock.fn();

    source.select(channel, "pusher:subscription_succeeded").addListener({next: subscribed});

    assert.deepEqual(xhr.open.mock.calls.map(call => call.arguments), [["POST", endpoint, true]]);
    assert.deepEqual(xhr.send.mock.calls.map(call => call.arguments), [
        [`socket_id=${socketId}&channel_name=${channel}&room=a%2Bb%20%26%20c`],
    ]);
    assert.deepEqual(xhr.setRequestHeader.mock.calls.map(call => call.arguments), [
        ["Content-Type", "application/x-www-form-urlencoded"],
        ["X-Test", "legacy"],
    ]);

    finishAuthorization(xhr, {auth: "test-key:legacy"});
    assert.deepEqual(sendEvent.mock.calls.map(call => call.arguments), [
        ["pusher:subscribe", {auth: "test-key:legacy", channel, channel_data: undefined}],
    ]);
    pusher.connection.emit("message", {channel, event: "pusher_internal:subscription_succeeded", data: {}});
    assert.equal(subscribed.mock.callCount(), 1);
});

const authorizationCanary = "test-key:authorization-response-canary";
const endpointCanary = "authorization-endpoint-canary";

function captureDebugLogs(t, destination) {
    const logs = [];
    const previousLog = Pusher.log;
    const previousLogToConsole = Pusher.logToConsole;
    const capture = message => logs.push(message);
    Pusher.log = destination === "custom logger" ? capture : undefined;
    Pusher.logToConsole = destination === "console";
    t.after(() => {
        Pusher.log = previousLog;
        Pusher.logToConsole = previousLogToConsole;
    });
    const consoleLog = t.mock.method(console, "log", destination === "console" ? capture : () => {});
    return {logs, consoleLog};
}

for (const destination of ["custom logger", "console"]) {
    test(`presence subscriptions redact credentials and incoming profiles in the ${destination}`, {timeout: 2000}, async t => {
        const auth = "test-key:subscription-signature-marker";
        const profile = "subscription-profile-marker";
        const channel = "presence-chat";
        const channel_data = JSON.stringify({user_id: "member", user_info: {name: profile}});
        const {logs, consoleLog} = captureDebugLogs(t, destination);

        const {promise: sentFrame, resolve: send} = Promise.withResolvers();
        const webSocket = {send, close() {}};
        t.mock.method(Pusher.Runtime, "createWebSocket", () => webSocket);
        const source = makePusherDriver("test-key", {
            cluster: "test",
            enabledTransports: ["ws"],
            enableStats: false,
            channelAuthorization: {
                customHandler: (_params, callback) => callback(null, {auth, channel_data}),
            },
        })(Stream.empty());
        t.after(() => source.dispose());

        webSocket.onopen();
        webSocket.onmessage({data: JSON.stringify({
            event: "pusher:connection_established",
            data: {socket_id: "123.456", activity_timeout: 120},
        })});
        const rosters = [];
        const added = [];
        source.selectMembers(channel).addListener({next: members => rosters.push(members)});
        source.selectMemberAdded(channel).addListener({next: member => added.push(member)});

        assert.deepEqual(JSON.parse(await sentFrame), {
            event: "pusher:subscribe",
            data: {auth, channel_data, channel},
        });
        assert.ok(logs.some(log =>
            log.includes("Event sent") && log.includes("pusher:subscribe") && log.includes(channel)
        ));
        const alice = {id: "alice", info: {name: "roster-profile-marker"}};
        const bob = {id: "bob", info: {name: "added-profile-marker"}};
        const receive = (event, data) => webSocket.onmessage({data: JSON.stringify({event, channel, data})});
        receive("pusher_internal:subscription_succeeded", JSON.stringify({
            presence: {hash: {alice: alice.info}, count: 1},
        }));
        assert.deepEqual(rosters.at(-1), [alice]);
        receive("pusher_internal:member_added", {user_id: bob.id, user_info: bob.info});

        assert.deepEqual(rosters.at(-1), [alice, bob]);
        assert.deepEqual(added, [bob]);
        for (const event of ["pusher_internal:subscription_succeeded", "pusher_internal:member_added"]) {
            assert.ok(logs.some(log => log.includes("Event recd") && log.includes(event) && log.includes(channel)));
        }
        assert.doesNotMatch(logs.join("\n"), /roster-profile-marker|added-profile-marker/);
        assert.ok(logs.every(log => !log.includes(auth) && !log.includes(profile)), JSON.stringify(logs));
        if (destination === "custom logger") assert.equal(consoleLog.mock.callCount(), 0);
    });
}

test("AJAX header setup failures hide credentials and allow a retry", t => {
    const channel = "private-chat";
    const credentialCanary = "synthetic-credential-canary";
    const validHeader = "Bearer valid-test-token";
    let header = `Bearer ${credentialCanary}\ninvalid`;
    const setRequestHeader = t.mock.fn((_name, value) => {
        if (value.includes("\n")) throw new Error(`Invalid header value: ${value}`);
    });
    const xhr = {open() {}, setRequestHeader, send: t.mock.fn()};
    const logs = [];
    const previousLog = Pusher.log;
    Pusher.log = message => logs.push(message);
    t.after(() => { Pusher.log = previousLog; });
    t.mock.method(Pusher.Runtime, "createXHR", () => xhr);
    t.mock.method(Pusher.prototype, "connect", () => {});
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {
            endpoint: "/pusher/auth",
            transport: "ajax",
            headersProvider: () => ({Authorization: header}),
        },
    })(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    pusher.connection.socket_id = "123.456";
    const sendEvent = t.mock.method(pusher, "send_event", () => true);
    const errors = [];

    source.select(channel, "pusher:subscription_error").addListener({next: error => errors.push(error)});

    const message = "AJAX channel authorization setup failed";
    assert.deepEqual(errors, [{type: "AuthError", error: message}]);
    assert.ok(logs.some(log => log.includes(message)));
    assert.ok(logs.every(log => !log.includes(credentialCanary)));
    assert.equal(xhr.send.mock.callCount(), 0);
    assert.equal(sendEvent.mock.callCount(), 0);

    header = validHeader;
    const subscribed = t.mock.fn();
    source.select(channel, "pusher:subscription_succeeded").addListener({next: subscribed});
    assert.deepEqual(setRequestHeader.mock.calls.at(-1).arguments, ["Authorization", validHeader]);
    assert.equal(xhr.send.mock.callCount(), 1);
    finishAuthorization(xhr, {auth: "test-key:retry"});
    assert.deepEqual(sendEvent.mock.calls.map(call => call.arguments), [
        ["pusher:subscribe", {auth: "test-key:retry", channel, channel_data: undefined}],
    ]);
    pusher.connection.emit("message", {channel, event: "pusher_internal:subscription_succeeded", data: {}});
    assert.equal(subscribed.mock.callCount(), 1);
    assert.equal(errors.length, 1);
});

test("failed AJAX authorization hides the endpoint URL from subscription errors and SDK logs", t => {
    assertAjaxAuthorizationRetry(t, "", /^Channel authorization request failed with HTTP status 403$/, 403);
});

test("malformed AJAX authorization hides the response body and allows a retry on the same connection", t => {
    assertAjaxAuthorizationRetry(
        t,
        `{"auth":"${authorizationCanary}"`,
        /JSON returned from channel-authorization endpoint was invalid/,
        200
    );
});

["null", "{}", '{"auth":42}'].forEach(responseText => {
    test(`AJAX authorization response ${responseText} reports a subscription error and allows a retry`, t => {
        assertAjaxAuthorizationRetry(t, responseText, /^Channel authorization response must contain an auth string$/);
    });
});

function assertAjaxAuthorizationRetry(t, responseText, message, status) {
    const channel = "private-chat";
    const endpoint = `/test/channel-auth?signature=${endpointCanary}`;
    const logs = [];
    const requests = [];
    const previousLog = Pusher.log;
    Pusher.log = message => logs.push(message);
    t.after(() => { Pusher.log = previousLog; });
    t.mock.timers.enable({apis: ["setTimeout"]});
    t.mock.method(Pusher.Runtime, "createXHR", () => {
        const xhr = {open: t.mock.fn(), setRequestHeader() {}, send() {}};
        requests.push(xhr);
        return xhr;
    });
    t.mock.method(Pusher.prototype, "connect", () => {});
    const source = makePusherDriver("test-key", {
        cluster: "test",
        authEndpoint: endpoint,
        authTransport: "ajax",
    })(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    pusher.connection.socket_id = "123.456";
    const sendEvent = t.mock.method(pusher, "send_event", () => true);
    const errors = [];
    source.select(channel, "pusher:subscription_error").addListener({next: error => errors.push(error)});

    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].open.mock.calls[0].arguments, ["POST", endpoint, true]);
    Object.assign(requests[0], {readyState: 4, status: status ?? 200, responseText});
    requests[0].onreadystatechange();
    assert.equal(errors.length, 1);
    assert.equal(errors[0].type, "AuthError");
    assert.equal(errors[0].status, status);
    assert.match(errors[0].error, message);
    assert.equal(JSON.stringify(errors).includes(authorizationCanary), false);
    assert.equal(JSON.stringify(errors).includes(endpointCanary), false);
    assert.ok(logs.some(message => message.includes(errors[0].error)));
    assert.equal(sendEvent.mock.callCount(), 0);

    const messages = [];
    source.select(channel, "message").addListener({next: message => messages.push(message)});
    assert.equal(requests.length, 2);
    finishAuthorization(requests[1], {auth: "test-key:retry"});
    assert.deepEqual(sendEvent.mock.calls.map(call => call.arguments), [
        ["pusher:subscribe", {auth: "test-key:retry", channel, channel_data: undefined}],
    ]);
    pusher.connection.emit("message", {channel, event: "pusher_internal:subscription_succeeded", data: {}});
    const data = {text: "hello"};
    pusher.connection.emit("message", {channel, event: "message", data});
    t.mock.timers.tick(10_000);
    assert.equal(pusher.connection.state, "connected");
    assert.equal(pusher.connection.socket_id, "123.456");
    assert.equal(pusher.channel(channel).subscribed, true);
    assert.deepEqual(messages, [data]);
    assert.equal(errors.length, 1);
    assert.equal(logs.some(message => message.includes(authorizationCanary)), false);
    assert.equal(logs.some(message => message.includes(endpointCanary)), false);
}

test("encrypted authorization reads the validated auth string only once", t => {
    const channel = "private-encrypted-room";
    const auth = "test-key:signature";
    let reads = 0;
    const response = {
        get auth() { return ++reads === 1 ? auth : undefined; },
        shared_secret: Buffer.alloc(32).toString("base64"),
    };
    t.mock.method(Pusher.prototype, "connect", () => {});
    const source = makePusherDriver("test-key", {
        cluster: "test",
        nacl: require("tweetnacl"),
        channelAuthorization: {customHandler: (_, callback) => callback(null, response)},
    })(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    pusher.connection.socket_id = "123.456";
    const sendEvent = t.mock.method(pusher, "send_event", () => true);

    source.select(channel, "message").addListener({next: assert.fail});
    assert.deepEqual(sendEvent.mock.calls.map(call => call.arguments), [
        ["pusher:subscribe", {auth, channel, channel_data: undefined}],
    ]);
    assert.equal(reads, 1);
});

test("encrypted authorization preserves frozen responses and drains a bounded burst in FIFO batches", async (t) => {
    const channel = "private-encrypted-room";
    const auth = "test-key:signature";
    const sharedSecret = Buffer.alloc(32).toString("base64");
    const response = Object.freeze({auth, shared_secret: sharedSecret});
    let respond;
    const requests = t.mock.fn((_, callback) => {
        respond = (result = response) => callback(null, result);
    });
    const nacl = require("tweetnacl");
    t.mock.method(Pusher.prototype, "connect", () => {});
    const source = makePusherDriver("test-key", {
        cluster: "test",
        nacl,
        channelAuthorization: {customHandler: requests},
    })(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    pusher.connection.socket_id = "123.456";
    const sendEvent = t.mock.method(pusher, "send_event", () => true);
    const messages = [];
    const listenerError = new Error("Message listener failed");
    const report = t.mock.method(console, "error", () => {});
    source.select(channel, "message").addListener({next: message => messages.push(message)});

    assert.equal(sendEvent.mock.callCount(), 0);
    await nextTurn();
    assert.doesNotThrow(respond);
    assert.deepEqual(sendEvent.mock.calls.map(call => call.arguments), [
        ["pusher:subscribe", {auth, channel, channel_data: undefined}],
    ]);
    assert.equal(response.shared_secret, sharedSecret);

    pusher.connection.emit("message", {channel, event: "pusher_internal:subscription_succeeded", data: {}});
    pusher.channel(channel).bind("message", message => {
        if (message === 1) throw listenerError;
    });
    const replacementKey = Buffer.alloc(32, 1);
    const payloads = Array.from({length: 10_000}, (_, index) => index);
    payloads.forEach(data => emitEncryptedMessage(pusher.connection, nacl, channel, replacementKey, data));
    assert.equal(requests.mock.callCount(), 2);
    assert.deepEqual(messages, []);

    const replacement = Object.freeze({auth, shared_secret: replacementKey.toString("base64")});
    respond(replacement);
    assert.deepEqual(messages, payloads.slice(0, 32));
    for (let count = 64; count <= 256; count += 32) {
        await delay(0);
        assert.deepEqual(messages, payloads.slice(0, count));
    }
    await delay(0);
    assert.deepEqual(messages, payloads.slice(0, 256));
    assert.deepEqual(report.mock.calls.map(call => call.arguments), [
        ["Pusher encrypted channel refresh callback threw", listenerError],
    ]);
    assert.equal(requests.mock.callCount(), 2);
    assert.equal(sendEvent.mock.callCount(), 1);
});

test("releasing an encrypted channel aborts its refresh on each rejoin", (t) => {
    mockTeardownTimers(t);
    t.mock.method(Pusher.prototype, "connect", () => {});
    const requests = mockAuthorizationRequests(t);
    const nacl = require("tweetnacl");
    const channel = "private-encrypted-room";
    const source = makePusherDriver("test-key", {cluster: "test", nacl})(Stream.never());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    const transport = completeHandshake(t, pusher.connection, "123.456");
    const messages = [];
    const listener = {next: message => messages.push(message)};
    const key = Buffer.alloc(32, 1);
    const reply = (xhr, secret) => finishAuthorization(xhr, {
        auth: "test-key:signature", shared_secret: secret.toString("base64"),
    });
    const join = () => {
        const stream = source.select(channel, "message");
        stream.addListener(listener);
        reply(requests.at(-1), Buffer.alloc(32));
        transport.emit("message", {channel, event: "pusher_internal:subscription_succeeded", data: {}});
        return stream;
    };

    const pending = source.select(channel, "message");
    pending.addListener(listener);
    pending.removeListener(listener);
    t.mock.timers.tick(1);
    assert.equal(requests[0].abort.mock.callCount(), 1);
    assert.equal(pusher.channel(channel), undefined);

    const released = Array.from({length: 3}, () => {
        const stream = join();
        const original = pusher.channel(channel);
        emitEncryptedMessage(transport, nacl, channel, key, "first");
        const refresh = requests.at(-1);
        emitEncryptedMessage(transport, nacl, channel, key, "second");
        assert.equal(requests.at(-1), refresh);
        stream.removeListener(listener);
        t.mock.timers.tick(1);
        assert.equal(pusher.channel(channel), undefined);
        assert.equal(refresh.abort.mock.callCount(), 1);
        assert.equal(pusher.connection.connection, transport);
        return {original, refresh};
    });

    join();
    emitEncryptedMessage(transport, nacl, channel, key, "replacement");
    released.forEach(({original, refresh}) => {
        reply(refresh, key);
        assert.deepEqual(Buffer.from(original.key), Buffer.alloc(32));
    });
    reply(requests.at(-1), key);
    assert.deepEqual(messages, ["replacement"]);
});

test("deferred teardown leaves a replacement SDK channel's refresh active", (t) => {
    mockTeardownTimers(t);
    t.mock.method(Pusher.prototype, "connect", () => {});
    const requests = mockAuthorizationRequests(t);
    const nacl = require("tweetnacl");
    const channel = "private-encrypted-room";
    const source = makePusherDriver("test-key", {cluster: "test", nacl})(Stream.never());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    const transport = completeHandshake(t, pusher.connection, "123.456");
    const response = {auth: "test-key:signature", shared_secret: Buffer.alloc(32).toString("base64")};
    const acknowledgement = {channel, event: "pusher_internal:subscription_succeeded", data: {}};
    const subscription = source.select(channel, "message").subscribe({next() {}});
    finishAuthorization(requests[0], response);
    transport.emit("message", acknowledgement);
    const key = Buffer.alloc(32, 1);
    emitEncryptedMessage(transport, nacl, channel, key, "old");
    subscription.unsubscribe();

    pusher.unsubscribe(channel);
    const replacement = pusher.subscribe(channel);
    finishAuthorization(requests[2], response);
    transport.emit("message", acknowledgement);
    const messages = [];
    replacement.bind("message", message => messages.push(message));
    emitEncryptedMessage(transport, nacl, channel, key, "new");
    t.mock.timers.tick(1);
    assert.equal(requests[1].abort.mock.callCount(), 1);
    assert.equal(requests[3].abort.mock.callCount(), 0);
    finishAuthorization(requests[3], {...response, shared_secret: key.toString("base64")});
    assert.deepEqual(messages, ["new"]);
});

for (const [firstCount, outcome] of [
    [64, "deliver"], [45, "deliver"], [64, "close"], [64, "dispose"], [45, "replace on last retry"],
]) {
    test(`synchronous key rotation after ${firstCount} retries: ${outcome}`, async (t) => {
        t.mock.method(Pusher.prototype, "connect", () => {});
        const nacl = require("tweetnacl");
        const channel = "private-encrypted-room";
        const key = Buffer.alloc(32, 1);
        const nextKey = Buffer.alloc(32, 2);
        const response = secret => ({auth: "test-key:signature", shared_secret: secret.toString("base64")});
        const requests = [];
        const authorize = (_, callback) => {
            requests.push(callback);
            if (requests.length === 3) callback(null, response(nextKey));
        };
        const source = makePusherDriver("test-key", {
            cluster: "test", nacl, channelAuthorization: {customHandler: authorize},
        })(Stream.never());
        t.after(() => source.dispose());
        const pusher = Pusher.instances.at(-1);
        const transport = completeHandshake(t, pusher.connection, "123.456");
        const messages = [];
        source.select(channel, "message").addListener({next: message => {
            messages.push(message);
            if (outcome === "replace on last retry" && messages.length === firstCount) {
                pusher.unsubscribe(channel);
                pusher.channels.add(channel, pusher);
            }
        }});
        requests[0](null, response(Buffer.alloc(32)));
        transport.emit("message", {channel, event: "pusher_internal:subscription_succeeded", data: {}});

        const payloads = Array.from({length: firstCount + 32}, (_, index) => index);
        const emit = secret => data => emitEncryptedMessage(transport, nacl, channel, secret, data);
        payloads.slice(0, firstCount).forEach(emit(key));
        requests[1](null, response(key));
        assert.deepEqual(messages, payloads.slice(0, 32));
        payloads.slice(firstCount).forEach(emit(nextKey));
        await delay(0);
        const expected = payloads.slice(0, outcome === "replace on last retry" ? firstCount : 64);
        assert.deepEqual(messages, expected);

        if (outcome === "close") transport.emit("closed");
        if (outcome === "dispose") source.dispose();
        await delay(0);
        assert.deepEqual(messages, outcome === "deliver" ? payloads : expected);
        assert.equal(requests.length, outcome === "deliver" ? 3 : 2);
    });
}

for (const outcome of ["close", "dispose", "replace channel", "dispose in listener", "rotate again"]) {
    test(`encrypted key refresh between batches: ${outcome}`, (t) => {
        t.mock.timers.enable({apis: ["setTimeout"]});
        t.mock.method(Pusher.prototype, "connect", () => {});
        const requests = [];
        const nacl = require("tweetnacl");
        const channel = "private-encrypted-room";
        const source = makePusherDriver("test-key", {
            cluster: "test",
            nacl,
            channelAuthorization: {customHandler: (_, callback) => requests.push(callback)},
        })(Stream.never());
        t.after(() => source.dispose());
        const pusher = Pusher.instances.at(-1);
        const transport = completeHandshake(t, pusher.connection, "123.456");
        const messages = [];
        source.select(channel, "message").addListener({next: message => messages.push(message)});
        const reply = key => requests.at(-1)(null, {
            auth: "test-key:signature", shared_secret: key.toString("base64"),
        });
        reply(Buffer.alloc(32));
        transport.emit("message", {channel, event: "pusher_internal:subscription_succeeded", data: {}});

        const key = Buffer.alloc(32, 1);
        const payloads = Array.from({length: 65}, (_, index) => index);
        payloads.forEach(data => emitEncryptedMessage(transport, nacl, channel, key, data));
        const original = pusher.channel(channel);
        const emit = t.mock.method(original, "emit");
        if (outcome === "dispose in listener") {
            original.bind("message", message => {
                if (message === 32) source.dispose();
            });
        }
        reply(key);
        assert.equal(emit.mock.callCount(), 32);
        const nextKey = Buffer.alloc(32, 2);
        emitEncryptedMessage(transport, nacl, channel, nextKey, 65);
        assert.equal(requests.length, 2);

        if (outcome === "close") transport.emit("closed");
        if (outcome === "dispose") source.dispose();
        if (outcome === "replace channel") {
            pusher.unsubscribe(channel);
            pusher.channels.add(channel, pusher);
        }
        t.mock.timers.tick(1);
        if (outcome === "rotate again") {
            assert.equal(requests.length, 3);
            reply(nextKey);
            assert.deepEqual(messages, [...payloads, 65]);
        } else {
            const delivered = outcome === "dispose in listener" ? 33 : 32;
            assert.equal(emit.mock.callCount(), delivered);
            assert.deepEqual(messages, payloads.slice(0, delivered));
            assert.equal(requests.length, 2);
        }
    });
}

for (const outcome of ["failure", "timeout", "close"]) {
    test(`an encrypted key refresh can be retried after ${outcome}`, (t) => {
        t.mock.timers.enable({apis: ["setTimeout"]});
        t.mock.method(Pusher.prototype, "connect", () => {});
        const requests = [];
        const nacl = require("tweetnacl");
        const channel = "private-encrypted-room";
        const originalKey = Buffer.alloc(32);
        const replacementKey = Buffer.alloc(32, 1);
        const reply = (index, key) =>
            requests[index](null, {auth: "test-key:signature", shared_secret: key.toString("base64")});
        const source = makePusherDriver("test-key", {
            cluster: "test",
            nacl,
            channelAuthorization: {customHandler: (_, callback) => requests.push(callback)},
        })(Stream.never());
        t.after(() => source.dispose());
        const {connection} = Pusher.instances.at(-1);
        t.mock.method(connection, "connect", () => connection.updateState("connecting"));
        let transport = completeHandshake(t, connection, "123.456");
        const messages = [];
        const acknowledgement = {channel, event: "pusher_internal:subscription_succeeded", data: {}};
        source.select(channel, "message").addListener({next: message => messages.push(message)});
        reply(0, originalKey);
        transport.emit("message", acknowledgement);

        emitEncryptedMessage(transport, nacl, channel, replacementKey, "dropped first");
        emitEncryptedMessage(transport, nacl, channel, replacementKey, "dropped second");
        assert.equal(requests.length, 2);
        if (outcome === "failure") requests[1](new Error("Refresh failed"), null);
        if (outcome === "timeout") t.mock.timers.tick(10_000);
        if (outcome === "close") {
            transport.emit("closed");
            assert.equal(transport.listenerCount("closed"), 0);
            t.mock.timers.tick(1_000);
            transport = completeHandshake(t, connection, "789.012");
            assert.equal(requests.length, 3);
            reply(2, originalKey);
            transport.emit("message", acknowledgement);
        }

        const retry = requests.length;
        emitEncryptedMessage(transport, nacl, channel, replacementKey, "retried");
        assert.equal(requests.length, retry + 1);
        reply(1, replacementKey);
        assert.deepEqual(messages, []);
        reply(retry, replacementKey);
        assert.deepEqual(messages, ["retried"]);
    });
}

function emitEncryptedMessage(transport, nacl, channel, key, data) {
    const nonce = nacl.randomBytes(nacl.secretbox.nonceLength);
    const ciphertext = nacl.secretbox(Buffer.from(JSON.stringify(data)), nonce, key);
    transport.emit("message", {
        channel,
        event: "message",
        data: {ciphertext: Buffer.from(ciphertext).toString("base64"), nonce: Buffer.from(nonce).toString("base64")},
    });
}

test("invalid encrypted AJAX authorization reports one subscription error and allows a retry", async (t) => {
    const channel = "private-encrypted-room";
    const requests = [];
    t.mock.timers.enable({apis: ["setTimeout"]});
    t.mock.method(Pusher.Runtime, "createXHR", () => {
        const xhr = {open() {}, setRequestHeader() {}, send() {}};
        requests.push(xhr);
        return xhr;
    });
    t.mock.method(Pusher.prototype, "connect", () => {});
    const source = makePusherDriver("test-key", {
        cluster: "test",
        nacl: require("tweetnacl"),
        channelAuthorization: {endpoint: "/test/channel-auth", transport: "ajax"},
    })(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    pusher.connection.socket_id = "123.456";
    const sendEvent = t.mock.method(pusher, "send_event", () => true);
    const errors = [];
    source.select(channel, "pusher:subscription_error").addListener({next: error => errors.push(error)});

    const auth = "test-key:signature";
    const invalidResponses = [
        null,
        {auth, shared_secret: "!!!!"},
        {auth, shared_secret: "A".repeat(42) + "!="},
    ];
    const failure = {type: "AuthError", error: "Invalid shared_secret for encrypted channel"};
    await nextTurn();
    invalidResponses.forEach((response, index) => {
        if (index > 0) source.select(channel, "message").addListener({next: assert.fail});
        assert.equal(requests.length, index + 1);
        assert.doesNotThrow(() => finishAuthorization(requests[index], response));
        assert.deepEqual(errors, Array(index + 1).fill(failure));
        assert.equal(pusher.channel(channel).subscriptionPending, false);
        assert.equal(sendEvent.mock.callCount(), 0);
    });

    const successes = [];
    source.select(channel, "pusher:subscription_succeeded").addListener({next: data => successes.push(data)});
    assert.equal(requests.length, invalidResponses.length + 1);
    const channel_data = JSON.stringify({user_id: "alice"});
    finishAuthorization(requests.at(-1), {auth, channel_data, shared_secret: Buffer.alloc(32).toString("base64")});
    assert.deepEqual(sendEvent.mock.calls.map(call => call.arguments), [
        ["pusher:subscribe", {auth, channel, channel_data}],
    ]);
    pusher.connection.emit("message", {channel, event: "pusher_internal:subscription_succeeded", data: {}});
    t.mock.timers.tick(10_000);
    assert.equal(pusher.channel(channel).subscribed, true);
    assert.deepEqual(successes, [{}]);
    assert.equal(errors.length, invalidResponses.length);
});

test("a legacy authorizer receives the channel and socket ID without starting AJAX", (t) => {
    t.mock.method(Pusher.prototype, "connect", () => {});
    const createXHR = t.mock.method(Pusher.Runtime, "createXHR", () => {
        assert.fail("The legacy authorizer should own the authorization request");
    });
    const authorize = t.mock.fn((_socketId, callback) => callback(new Error("Legacy authorization denied"), null));
    const authorizer = t.mock.fn(() => ({authorize}));
    const source = makePusherDriver("test-key", {cluster: "test", authorizer})(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    pusher.connection.socket_id = "123.456";
    const errors = [];
    source.select("private-chat", "pusher:subscription_error").addListener({next: error => errors.push(error)});

    assert.equal(authorizer.mock.calls[0].arguments[0].name, "private-chat");
    assert.equal(authorize.mock.calls[0].arguments[0], "123.456");
    assert.equal(createXHR.mock.callCount(), 0);
    assert.deepEqual(errors, [{type: "AuthError", error: "Legacy authorization denied"}]);
});

test("custom authorization ignores late results and clears timers after synchronous errors", (t) => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    t.mock.method(Pusher.prototype, "connect", () => {});
    const createXHR = t.mock.method(Pusher.Runtime, "createXHR", () => {
        assert.fail("The custom handler should own the authorization request");
    });
    const failure = new Error("Custom authorization failed");
    const customHandler = t.mock.fn(() => { throw failure; });
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {transport: "ajax", customHandler},
    })(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    pusher.connection.socket_id = "123.456";
    const params = {channelName: "private-chat", socketId: pusher.connection.socket_id};
    const callback = t.mock.fn();
    const authorize = pusher.config.channelAuthorizer;

    authorize(params, callback);
    assert.deepEqual(callback.mock.calls.map(call => call.arguments), [[failure, null]]);
    t.mock.timers.tick(10_000);
    assert.equal(callback.mock.callCount(), 1);

    customHandler.mock.mockImplementation(() => {});
    authorize(params, callback);
    t.mock.timers.tick(10_000);
    assert.equal(callback.mock.callCount(), 2);
    const [error, data] = callback.mock.calls[1].arguments;
    assert.equal(error.message, "Channel authorization timed out");
    assert.equal(data, null);

    const [receivedParams, complete] = customHandler.mock.calls[1].arguments;
    assert.deepEqual(receivedParams, params);
    complete(null, {auth: "test-key:late"});
    assert.equal(callback.mock.callCount(), 2);
    assert.equal(createXHR.mock.callCount(), 0);

    customHandler.mock.mockImplementation(() => { throw null; });
    authorize(params, callback);
    const [nonError] = callback.mock.calls[2].arguments;
    assert.equal(nonError.message, "Channel authorization failed");
    assert.equal(nonError.cause, null);

    customHandler.mock.mockImplementation(() => { throw "Authorization denied"; });
    authorize(params, callback);
    const [stringError] = callback.mock.calls[3].arguments;
    assert.equal(stringError.message, "Authorization denied");
    assert.equal(stringError.cause, "Authorization denied");

    customHandler.mock.mockImplementation((_, complete) => complete(null, {auth: "test"}));
    assert.throws(() => authorize(params, () => { throw failure; }), error => error === failure);
});

test("a late custom authorization result cannot subscribe a channel during its retry", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    t.mock.method(Pusher.prototype, "connect", () => {});
    const customHandler = t.mock.fn();
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {customHandler},
    })(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    const {connection} = pusher;
    connection.state = "connected";
    attachMockTransport(connection);
    connection.socket_id = "123.456";
    const sendEvent = t.mock.method(pusher, "send_event", () => true);
    const channel = "private-chat";
    const errors = [];
    const messages = [];
    source.select(channel, "pusher:subscription_error").addListener({next: error => errors.push(error)});

    t.mock.timers.tick(10_000);
    const timeout = {type: "AuthError", error: "Channel authorization timed out"};
    assert.deepEqual(errors, [timeout]);
    source.select(channel, "message").addListener({next: message => messages.push(message)});
    assert.equal(customHandler.mock.callCount(), 2);
    const [, expired] = customHandler.mock.calls[0].arguments;
    const [, retry] = customHandler.mock.calls[1].arguments;

    expired(null, {auth: "test-key:expired"});
    assert.equal(sendEvent.mock.callCount(), 0);
    retry(null, {auth: "test-key:retry"});
    assert.deepEqual(sendEvent.mock.calls.map(call => call.arguments), [
        ["pusher:subscribe", {auth: "test-key:retry", channel, channel_data: undefined}],
    ]);
    connection.emit("message", {channel, event: "pusher_internal:subscription_succeeded", data: {}});
    connection.emit("message", {channel, event: "message", data: "hello"});
    assert.deepEqual(messages, ["hello"]);
    assert.deepEqual(errors, [timeout]);
});

test("a late error listener retries a synchronous failure during automatic subscription", (t) => {
    const channelName = "private-chat";
    const customHandler = t.mock.fn((_, callback) => callback(new Error("Automatic attempt failed"), null));
    t.mock.method(Pusher.prototype, "connect", () => {});
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {customHandler},
    })(Stream.empty());
    t.after(() => source.dispose());
    source.select(channelName, "message").addListener({next: assert.fail});
    assert.equal(customHandler.mock.callCount(), 0);

    completeHandshake(t, Pusher.instances.at(-1).connection, "123.456");
    assert.equal(customHandler.mock.callCount(), 1);
    const states = [];
    source.selectSubscriptionState(channelName).addListener({next: state => states.push(state)});
    assert.deepEqual(states, [{
        status: "failed",
        cause: {type: "AuthError", error: "Automatic attempt failed"},
    }]);
    assert.equal(customHandler.mock.callCount(), 1);

    customHandler.mock.mockImplementation((_, callback) => callback(new Error("Retry failed"), null));
    const errors = [];
    source.select(channelName, "pusher:subscription_error").addListener({next: error => errors.push(error)});
    assert.equal(customHandler.mock.callCount(), 2);
    assert.deepEqual(errors, [{type: "AuthError", error: "Retry failed"}]);
});

test("a synchronous authorization throw during connection fails queued sends before a retry", (t) => {
    const channelName = "private-chat";
    const failure = new Error("Custom authorization failed");
    const auth = "test-key:retry";
    const customHandler = t.mock.fn(() => { throw failure; });
    t.mock.method(Pusher.prototype, "connect", () => {});
    const sink = Stream.create();
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {customHandler},
    })(sink);
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    const sendEvent = t.mock.method(pusher, "send_event", () => true);
    const subscriptionErrors = [];
    const sendErrors = [];
    source.select(channelName, "pusher:subscription_error")
        .addListener({next: error => subscriptionErrors.push(error)});
    source.selectSendErrors(channelName).addListener({next: error => sendErrors.push(error)});
    const queued = {channelName, eventName: "client-message", data: "queued"};
    sink.shamefullySendNext(queued);
    assert.equal(customHandler.mock.callCount(), 0);
    assert.deepEqual(sendErrors, []);

    pusher.connection.socket_id = "123.456";
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    pusher.connection.emit("connected");
    const cause = {type: "AuthError", error: failure.message};
    assert.deepEqual(subscriptionErrors, [cause]);
    assert.deepEqual(sendErrors, [{payload: queued, reason: "subscription-error", cause}]);
    assert.equal(pusher.channel(channelName).subscriptionPending, false);

    customHandler.mock.mockImplementation((_, complete) => complete(null, {auth}));
    source.select(channelName, "message").addListener({next: assert.fail});
    const retry = {...queued, data: "retry"};
    sink.shamefullySendNext(retry);
    pusher.connection.emit("message", {
        channel: channelName, event: "pusher_internal:subscription_succeeded", data: {},
    });
    assert.deepEqual(sendEvent.mock.calls.map(call => call.arguments), [
        ["pusher:subscribe", {auth, channel: channelName, channel_data: undefined}],
        ["client-message", retry.data, channelName],
    ]);
    assert.equal(sendErrors.length, 1);
});

function createSourceWithThrowingCleanup(t) {
    t.mock.method(Pusher.prototype, "connect", () => {});
    const customHandler = (_, callback) => {
        callback(null, {auth: "test-key:signature"});
        throw new Error("Cleanup failed");
    };
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {customHandler},
    })(Stream.empty());
    t.after(() => source.dispose());
    return {source, pusher: Pusher.instances.at(-1)};
}

test("an authorizer cleanup error leaves a single subscription pending until acknowledgement", (t) => {
    const {source, pusher} = createSourceWithThrowingCleanup(t);
    const transport = completeHandshake(t, pusher.connection, "123.456");
    const channel = "private-chat";
    const messages = [];
    const states = [];
    source.select(channel, "message").addListener({next: data => messages.push(data), error: assert.fail});
    assert.equal(pusher.channel(channel).subscriptionPending, true);
    source.selectSubscriptionState(channel).addListener({next: state => states.push(state), error: assert.fail});
    assert.deepEqual(states, [{status: "joining"}]);
    assert.equal(transport.send_event.mock.callCount(), 1);

    transport.emit("message", {channel, event: "pusher_internal:subscription_succeeded", data: {}});
    transport.emit("message", {channel, event: "message", data: "hello"});
    assert.deepEqual(states, [{status: "joining"}, {status: "ready"}]);
    assert.deepEqual(messages, ["hello"]);
});

test("an authorizer cleanup error allows automatic subscription of the next channel", (t) => {
    const {source, pusher} = createSourceWithThrowingCleanup(t);
    const channels = ["private-first", "private-second"];
    channels.forEach(channel => source.select(channel, "message").addListener({next: assert.fail}));

    const transport = completeHandshake(t, pusher.connection, "123.456");
    const frames = transport.send_event.mock.calls.map(({arguments: [event, data]}) => [event, data.channel]);
    assert.deepEqual(frames, channels.map(channel => ["pusher:subscribe", channel]));
});

test("custom authorization preserves exceptions from the result callback", (t) => {
    t.mock.method(Pusher.prototype, "connect", () => {});
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {customHandler: (_, callback) => callback(null, {auth: "test-key:signature"})},
    })(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    const socketId = "123.456";
    Object.assign(pusher.connection, {state: "connected", socket_id: socketId});
    attachMockTransport(pusher.connection);
    const failure = new Error("Result callback failed");
    assert.throws(() => pusher.config.channelAuthorizer({channelName: "private-chat", socketId}, () => {
        throw failure;
    }), error => error === failure);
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
    attachMockTransport(pusher.connection);
    pusher.connection.socket_id = socketId;
    const sendEvent = t.mock.method(pusher, "send_event", () => true);
    const source = new MainPusherSource(pusher);
    const onMessage = t.mock.fn();
    const onError = t.mock.fn(() => {
        const messages = source.select(channelName, "message").subscribe({next: onMessage});
        t.after(() => messages.unsubscribe());
    });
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

test("the first listener receives a synchronous authorization failure", (t) => {
    t.mock.method(Pusher.prototype, "connect", () => {});
    const pusher = new Pusher("test-key", {
        cluster: "test",
        channelAuthorization: {
            customHandler: (_, callback) => callback(new Error("Authorization denied"), null),
        },
    });
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    pusher.connection.socket_id = "123.456";

    const source = new MainPusherSource(pusher);
    const errors = [];
    const subscription = source.select("private-chat", "pusher:subscription_error")
        .subscribe({next: error => errors.push(error)});
    t.after(() => subscription.unsubscribe());

    assert.deepEqual(errors, [{type: "AuthError", error: "Authorization denied"}]);
});

for (const [selector, wrapError] of [
    ["select", data => data],
    ["selectWithMetadata", data => ({data, metadata: {}})],
]) {
    test(`${selector} retries on a fresh connection when a timeout supersedes a buffered authorization error`, (t) => {
        t.mock.timers.enable({apis: ["setTimeout"]});
        t.mock.method(Pusher.prototype, "connect", () => {});
        const channel = "private-chat";
        let denied = false;
        const customHandler = t.mock.fn(({socketId}, callback) => {
            if (denied) callback(new Error("Authorization denied"), null);
            else callback(null, {auth: socketId});
        });
        const source = makePusherDriver("test-key", {
            cluster: "test",
            channelAuthorization: {customHandler},
        })(Stream.empty());
        t.after(() => source.dispose());
        const pusher = Pusher.instances.at(-1);
        const {connection} = pusher;
        const connect = t.mock.method(pusher, "connect", () => connection.updateState("connecting"));
        completeHandshake(t, connection, "123.456");
        source.select(channel, "message").addListener({});
        t.mock.timers.tick(10_000);
        assert.equal(connect.mock.callCount(), 1);

        denied = true;
        const retry = completeHandshake(t, connection, "789.012");
        source.select(channel, "announcement").addListener({});
        assert.equal(customHandler.mock.callCount(), 3);
        denied = false;
        source.select(channel, "update").addListener({});
        assert.equal(retry.send_event.mock.callCount(), 1);
        t.mock.timers.tick(10_000);
        assert.equal(retry.close.mock.callCount(), 0);

        const errors = [];
        source[selector](channel, "pusher:subscription_error").addListener({next: error => errors.push(error)});
        assert.deepEqual(errors, []);
        assert.equal(retry.close.mock.callCount(), 1);
        assert.equal(connect.mock.callCount(), 2);
        const replacement = completeHandshake(t, connection, "345.678");
        assert.deepEqual(replacement.send_event.mock.calls[0].arguments, [
            "pusher:subscribe", {auth: "345.678", channel, channel_data: undefined}, undefined,
        ]);
    });

    test(`${selector} buffers a synchronous retry failure only after its last listener leaves`, (t) => {
        t.mock.timers.enable({apis: ["setTimeout"]});
        t.mock.method(Pusher.prototype, "connect", () => {});
        const customHandler = t.mock.fn((_, callback) => {
            callback(new Error(`Denied ${customHandler.mock.callCount() + 1}`), null);
        });
        const pusher = new Pusher("test-key", {
            cluster: "test",
            channelAuthorization: {customHandler},
        });
        pusher.connection.state = "connected";
        attachMockTransport(pusher.connection);
        pusher.connection.socket_id = "123.456";
        const source = new MainPusherSource(pusher);
        t.after(() => source.dispose());
        const errors = () => source[selector]("private-chat", "pusher:subscription_error");
        const retry = () => source.select("private-chat", "message").addListener({next: assert.fail});
        const failure = attempt => wrapError({type: "AuthError", error: `Denied ${attempt}`});
        const received = [];
        const listener = {next: error => received.push(error)};

        const first = errors().subscribe(listener);
        assert.deepEqual(received, [failure(1)]);
        first.unsubscribe();
        retry();
        t.mock.timers.tick(1);

        errors().addListener(listener);
        assert.equal(customHandler.mock.callCount(), 2);
        assert.deepEqual(received, [failure(1), failure(2)]);

        const fresh = [];
        const observe = {next: error => fresh.push(error)};
        const second = errors().subscribe(observe);
        assert.deepEqual(fresh, [failure(3)]);
        second.unsubscribe();
        retry();
        assert.deepEqual(received, [failure(1), failure(2), failure(3), failure(4)]);

        errors().addListener(observe);
        assert.equal(customHandler.mock.callCount(), 5);
        assert.deepEqual(fresh, [failure(3), failure(5)]);
    });

    test(`${selector} discards a buffered authorization error after reconnecting`, (t) => {
        const channelName = "private-chat";
        const subscriptionError = "pusher:subscription_error";
        let finishReplacement;
        const customHandler = t.mock.fn(({socketId}, callback) => {
            if (socketId === "123.456") callback(new Error("Previous authorization failed"), null);
            else finishReplacement = callback;
        });
        t.mock.method(Pusher.prototype, "connect", () => {});
        const source = makePusherDriver("test-key", {
            cluster: "test",
            channelAuthorization: {customHandler},
        })(Stream.empty());
        t.after(() => source.dispose());
        const {connection} = Pusher.instances.at(-1);
        connection.state = "connected";
        attachMockTransport(connection);
        connection.socket_id = "123.456";
        source.select(channelName, "message").addListener({next: assert.fail});
        assert.equal(customHandler.mock.callCount(), 1);
        const states = [];
        source.selectSubscriptionState(channelName).addListener({next: state => states.push(state)});
        assert.deepEqual(states, [{
            status: "failed",
            cause: {type: "AuthError", error: "Previous authorization failed"},
        }]);

        connection.state = "connecting";
        connection.emit("connecting");
        connection.state = "connected";
        attachMockTransport(connection);
        connection.socket_id = "789.012";
        connection.emit("connected", {socket_id: connection.socket_id});
        assert.equal(customHandler.mock.callCount(), 2);

        const errors = [];
        source[selector](channelName, subscriptionError).addListener({next: error => errors.push(error)});
        assert.deepEqual(errors, []);
        assert.deepEqual(states.map(({status}) => status), ["failed", "joining"]);

        const failure = new Error("Replacement authorization failed");
        finishReplacement(failure, null);
        finishReplacement(failure, null);
        const cause = {type: "AuthError", error: failure.message};
        assert.deepEqual(errors, [wrapError(cause)]);
        assert.equal(states.length, 3);
        assert.deepEqual(states.at(-1), {status: "failed", cause});
        assert.equal(customHandler.mock.callCount(), 2);
    });
}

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
    attachMockTransport(pusher.connection);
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
    attachMockTransport(pusher.connection);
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
        // xstream defers teardown of both the mapped stream and its input.
        await delay(0);
        await delay(0);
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

test("fails queued client events when Pusher never confirms an authorized subscription", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    t.mock.method(Pusher.prototype, "connect", () => {});
    const sink = Stream.create();
    const auth = "test-key:signature";
    const source = makePusherDriver("test-key", {
        cluster: "test",
        channelAuthorization: {customHandler: (_, callback) => callback(null, {auth})},
    })(sink);
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    const {connection} = pusher;
    const connect = t.mock.method(pusher, "connect", () => connection.updateState("connecting"));
    const channelName = "private-chat";
    const eventName = "client-message";
    const first = {channelName, eventName, data: "first"};
    const second = {...first, data: "second"};
    const errors = [];
    const states = [];
    source.selectSubscriptionState(channelName).addListener({next: state => states.push(state)});
    source.selectSendErrors(channelName).addListener({next: error => errors.push(error)});

    sink.shamefullySendNext(first);
    t.mock.timers.tick(20_000);
    assert.deepEqual(errors, []);

    const initial = completeHandshake(t, connection, "123.456");
    t.mock.timers.tick(9_999);
    sink.shamefullySendNext(second);
    assert.deepEqual(errors, []);
    assert.deepEqual(initial.send_event.mock.calls.map(call => call.arguments), [
        ["pusher:subscribe", {auth, channel: channelName, channel_data: undefined}, undefined],
    ]);

    t.mock.timers.tick(1);
    const cause = {type: "SubscriptionError", error: "Channel subscription acknowledgement timed out"};
    assert.deepEqual(errors, [first, second].map(payload => ({payload, reason: "subscription-error", cause})));
    assert.deepEqual(states, [{status: "joining"}, {status: "failed", cause}, {status: "joining"}]);
    assert.equal(initial.close.mock.callCount(), 1);
    assert.equal(connect.mock.callCount(), 1);

    const retry = completeHandshake(t, connection, "789.012");
    retry.emit("message", {
        channel: channelName, event: "pusher_internal:subscription_succeeded", data: {},
    });
    assert.deepEqual(states.map(({status}) => status), ["joining", "failed", "joining", "ready"]);
    assert.equal(retry.send_event.mock.callCount(), 1);
    sink.shamefullySendNext({...first, data: "new"});
    assert.deepEqual(retry.send_event.mock.calls[1].arguments, [eventName, "new", channelName]);
    assert.equal(errors.length, 2);
});
