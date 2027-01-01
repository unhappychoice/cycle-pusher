const assert = require("node:assert/strict");
const {test} = require("node:test");
const attachMockTransport = require("./mock-transport.cjs");
const {setTimeout: delay} = require("node:timers/promises");
const Pusher = require("pusher-js");
const Stream = require("xstream").default;
const {makePusherDriver} = require("../dist");
const {MainPusherSource} = require("../dist/MainPusherSource");

function createPusher() {
    const channels = new Map();
    const add = name => {
        if (!channels.has(name)) {
            const callbacks = new Set();
            channels.set(name, {
                callbacks,
                subscribed: true,
                members: { members: { alice: { name: "Alice" } } },
                bind() {},
                unbind() {},
                bind_global: callback => callbacks.add(callback),
                unbind_global: callback => callbacks.delete(callback),
                emit: (event, data) => callbacks.forEach(callback => callback(event, data))
            });
        }
        return channels.get(name);
    };
    return {
        connection: { bind() {}, unbind() {} },
        channels: { add },
        channel: name => channels.get(name),
        subscribe: add,
        unsubscribe: name => channels.delete(name)
    };
}

class OfflinePusher extends Pusher {
    sent = [];

    connect() {}

    send_event(event, data) {
        this.sent.push([event, data]);
        return true;
    }

    changeState(state) {
        if (state === "connected") attachMockTransport(this.connection);
        this.connection.state = state;
        this.connection.emit(state);
    }
}

function listen(stream) {
    const values = [];
    const subscription = stream.subscribe({ next: value => values.push(value) });
    return { values, stop: () => subscription.unsubscribe() };
}

async function flushStops() {
    // xstream defers producer teardown by one timer per stream layer.
    for (let layer = 0; layer < 5; layer++) await delay(0);
}

test("disposal empties the retained source's SDK channel registry", async t => {
    const connect = t.mock.method(Pusher.prototype, "connect", () => {});
    const sink = Stream.create();
    const source = makePusherDriver("test", {
        cluster: "mt1",
        channelAuthorization: {customHandler: (_, callback) => callback(null, {auth: "test"})}
    })(sink);
    t.after(() => source.dispose());
    const pusher = connect.mock.calls[0].this;
    const sendEvent = t.mock.method(pusher, "send_event", () => true);
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    pusher.connection.socket_id = "123.456";
    attachMockTransport(pusher.connection);

    const complete = t.mock.fn();
    const messages = source.select("active", "message");
    messages.addListener({complete});
    const cancelled = source.select("cancelled", "message").subscribe({});
    const outbound = source.select("private-outbound", "message").subscribe({});
    sink.shamefullySendNext({channelName: "private-outbound", eventName: "client-message", data: "hello"});
    for (const channel of ["active", "private-outbound"]) {
        pusher.connection.emit("message", {channel, event: "pusher_internal:subscription_succeeded", data: {}});
        assert.equal(pusher.channel(channel).subscribed, true);
    }
    assert.deepEqual(sendEvent.mock.calls.at(-1).arguments, ["client-message", "hello", "private-outbound"]);
    cancelled.unsubscribe();
    outbound.unsubscribe();
    await flushStops();

    assert.deepEqual(pusher.allChannels().map(({name}) => name).sort(), ["active", "cancelled", "private-outbound"]);
    assert.equal(pusher.channel("cancelled").subscriptionPending, true);
    assert.equal(pusher.channel("cancelled").subscriptionCancelled, true);
    source.dispose();

    assert.equal(pusher.connection.state, "disconnected");
    assert.equal(complete.mock.callCount(), 1);
    assert.equal(source.pusher, pusher);
    assert.deepEqual(pusher.allChannels(), []);
});

test("a throwing error handler does not interrupt other member selectors", t => {
    const pusher = createPusher();
    const source = new MainPusherSource(pusher);
    const failure = new Error("Member snapshot failed");
    const handlerFailure = new Error("Error handler failed");
    const report = t.mock.method(console, "error", () => {});
    const errors = [];
    source.selectMemberAdded("presence-room").addListener({ error: () => { throw handlerFailure; } });
    source.selectMemberAdded("presence-room").addListener({ error: error => errors.push(error) });

    pusher.channel("presence-room").emit("pusher:member_added", {
        id: "bob",
        get info() { throw failure; }
    });

    assert.deepEqual(errors, [failure]);
    assert.deepEqual(report.mock.calls.map(call => call.arguments), [
        ["Pusher receive selector threw", handlerFailure]
    ]);
});

test("the presence roster updates after an earlier member-added selector throws", t => {
    const pusher = createPusher();
    const source = new MainPusherSource(pusher);
    const failure = new Error("Member-added listener failed");
    const report = t.mock.method(console, "error", () => {});
    const joined = source.selectMemberAdded("presence-room").subscribe({
        next: () => { throw failure; }
    });
    const members = listen(source.selectMembers("presence-room"));
    t.after(() => {
        joined.unsubscribe();
        members.stop();
    });

    const channel = pusher.channel("presence-room");
    const alice = {id: "alice", info: {name: "Alice"}};
    const bob = {id: "bob", info: {name: "Bob"}};
    assert.deepEqual(members.values, [[alice]]);
    channel.members.members.bob = bob.info;
    channel.emit("pusher:member_added", bob);

    assert.deepEqual(members.values, [[alice], [alice, bob]]);
    assert.deepEqual(report.mock.calls.map(call => call.arguments), [
        ["Pusher receive selector threw", failure]
    ]);
});

test("a later roster selector receives the same join update after an earlier roster listener throws", t => {
    const pusher = createPusher();
    const source = new MainPusherSource(pusher);
    const failure = new Error("Roster listener failed");
    const report = t.mock.method(console, "error", () => {});
    const first = source.selectMembers("presence-room").subscribe({
        next: members => {
            if (members.length === 2) throw failure;
        }
    });
    const second = listen(source.selectMembers("presence-room"));
    t.after(() => {
        first.unsubscribe();
        second.stop();
    });

    const channel = pusher.channel("presence-room");
    const alice = {id: "alice", info: {name: "Alice"}};
    const bob = {id: "bob", info: {name: "Bob"}};
    assert.deepEqual(second.values, [[alice]]);
    channel.members.members.bob = bob.info;
    channel.emit("pusher:member_added", bob);

    assert.deepEqual(second.values, [[alice], [alice, bob]]);
    assert.deepEqual(report.mock.calls.map(call => call.arguments), [
        ["Pusher receive selector threw", failure]
    ]);
});

test("ordinary event selectors receive the payload in registration order after a selector throws", t => {
    const pusher = createPusher();
    const source = new MainPusherSource(pusher);
    const failure = new Error("Message listener failed");
    const deliveries = [];
    const report = t.mock.method(console, "error", () => {});
    const first = source.select("room", "message").subscribe({
        next: data => {
            deliveries.push(["first", data]);
            throw failure;
        }
    });
    const second = source.select("room", "message").subscribe({
        next: data => deliveries.push(["second", data])
    });
    t.after(() => {
        first.unsubscribe();
        second.unsubscribe();
    });

    const payload = {message: "hello"};
    pusher.channel("room").emit("message", payload);

    assert.deepEqual(deliveries, [["first", payload], ["second", payload]]);
    assert.deepEqual(report.mock.calls.map(call => call.arguments), [
        ["Pusher receive selector threw", failure]
    ]);
});

test("a throwing observer does not interrupt delivery on a shared event stream", t => {
    const pusher = createPusher();
    const source = new MainPusherSource(pusher);
    const messages$ = source.select("room", "message");
    const failure = new Error("Message listener failed");
    const report = t.mock.method(console, "error", () => {});
    const deliveries = [];
    const first = messages$.subscribe({
        next: data => {
            deliveries.push(["first", data]);
            throw failure;
        }
    });
    const second = messages$.subscribe({ next: data => deliveries.push(["second", data]) });
    t.after(() => {
        first.unsubscribe();
        second.unsubscribe();
    });

    const channel = pusher.channel("room");
    assert.equal(channel.callbacks.size, 1);
    channel.emit("message", "hello");
    channel.emit("message", "again");

    assert.deepEqual(deliveries, [
        ["first", "hello"], ["second", "hello"],
        ["first", "again"], ["second", "again"]
    ]);
    assert.deepEqual(report.mock.calls.map(call => call.arguments), [
        ["Pusher receive selector threw", failure],
        ["Pusher receive selector threw", failure]
    ]);
});

test("driver invocations keep receive bindings and outbound retention independent", async t => {
    const connect = t.mock.method(Pusher.prototype, "connect", () => {});
    const driver = makePusherDriver("test", { cluster: "mt1" });
    const firstSource = driver(Stream.never());
    const outgoing$ = Stream.create();
    const secondSource = driver(outgoing$);
    assert.notEqual(firstSource, secondSource);
    assert.equal(connect.mock.callCount(), 2);
    const [firstPusher, secondPusher] = connect.mock.calls.map(call => call.this);

    const first = listen(firstSource.select("private-room", "message"));
    const second = listen(secondSource.select("private-room", "message"));
    const firstChannel = firstPusher.channel("private-room");
    const secondChannel = secondPusher.channel("private-room");
    assert.notEqual(firstChannel, secondChannel);
    secondChannel.emit("message", "only the second client");
    assert.deepEqual(first.values, []);
    assert.deepEqual(second.values, ["only the second client"]);

    secondPusher.connection.state = "connected";
    attachMockTransport(secondPusher.connection);
    secondChannel.subscribed = true;
    const trigger = t.mock.method(secondChannel, "trigger", () => {});
    outgoing$.shamefullySendNext({
        channelName: "private-room", eventName: "client-message", data: "hello"
    });
    first.stop();
    second.stop();
    await flushStops();
    assert.equal(firstPusher.channel("private-room"), undefined);
    assert.equal(secondPusher.channel("private-room"), secondChannel);
    assert.deepEqual(trigger.mock.calls.map(call => call.arguments), [["client-message", "hello"]]);
});

test("a queued send survives receive teardown and drains on subscription success", async t => {
    const connect = t.mock.method(Pusher.prototype, "connect", () => {});
    const sink = Stream.create();
    const source = makePusherDriver("test", {cluster: "mt1"})(sink);
    t.after(() => source.dispose());
    const pusher = connect.mock.calls[0].this;
    const channelName = "private-room";
    const receiver = listen(source.select(channelName, "message"));
    const channel = pusher.channel(channelName);
    const trigger = t.mock.method(channel, "trigger", () => true);

    sink.shamefullySendNext({channelName, eventName: "client-message", data: "queued"});
    receiver.stop();
    await flushStops();
    assert.equal(pusher.channel(channelName), channel);
    assert.equal(channel.global_callbacks.length, 0);
    assert.equal(trigger.mock.callCount(), 0);

    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    channel.handleEvent({event: "pusher_internal:subscription_succeeded", data: {}});
    assert.deepEqual(trigger.mock.calls.map(call => call.arguments), [["client-message", "queued"]]);
});

test("an outbound-only channel drains new sends after resubscribing", async t => {
    const connect = t.mock.method(Pusher.prototype, "connect", () => {});
    const sink = Stream.create();
    const source = makePusherDriver("test", {cluster: "mt1"})(sink);
    t.after(() => source.dispose());
    const pusher = connect.mock.calls[0].this;
    const channelName = "private-room";
    const receiver = listen(source.select(channelName, "message"));
    const channel = pusher.channel(channelName);
    const trigger = t.mock.method(channel, "trigger", () => true);
    const succeed = () => channel.handleEvent({event: "pusher_internal:subscription_succeeded", data: {}});
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    succeed();
    sink.shamefullySendNext({channelName, eventName: "client-message", data: "first"});

    receiver.stop();
    await flushStops();
    const errors = [];
    source.selectSendErrors(channelName).addListener({next: error => errors.push(error)});
    channel.disconnect();
    pusher.connection.state = "connecting";
    sink.shamefullySendNext({channelName, eventName: "client-message", data: "second"});
    assert.equal(trigger.mock.callCount(), 1);
    pusher.connection.state = "connected";
    succeed();
    assert.deepEqual(trigger.mock.calls.map(call => call.arguments), [
        ["client-message", "first"],
        ["client-message", "second"],
    ]);
    assert.deepEqual(errors, []);

    t.mock.method(pusher, "send_event", () => true);
    source.releaseOutboundChannel(channelName);
    assert.equal(pusher.channel(channelName), undefined);
});

test("selectors bind lazily, share a callback and resume after the last listener leaves", async () => {
    const pusher = createPusher();
    const source = new MainPusherSource(pusher);
    const message$ = source.select("room", "message");
    const typing$ = source.select("room", "typing");
    assert.equal(pusher.channel("room"), undefined);

    const messages = listen(message$);
    const otherMessages = listen(message$);
    const typing = listen(typing$);
    const channel = pusher.channel("room");
    assert.equal(channel.callbacks.size, 1);
    channel.emit("message", "hello");
    assert.deepEqual(messages.values, ["hello"]);
    assert.deepEqual(otherMessages.values, ["hello"]);
    assert.deepEqual(typing.values, []);

    messages.stop();
    typing.stop();
    await flushStops();
    assert.equal(channel.callbacks.size, 1);
    channel.emit("message", "still listening");
    assert.deepEqual(messages.values, ["hello"]);
    assert.deepEqual(otherMessages.values, ["hello", "still listening"]);

    otherMessages.stop();
    await flushStops();
    assert.equal(channel.callbacks.size, 0);
    assert.equal(pusher.channel("room"), undefined);

    const restarted = listen(message$);
    const restartedChannel = pusher.channel("room");
    assert.equal(restartedChannel.callbacks.size, 1);
    restartedChannel.emit("message", "back");
    assert.deepEqual(restarted.values, ["back"]);
    restarted.stop();
    await flushStops();
});

test("listening again reinstates a cancelled pending subscription", async () => {
    const pusher = new OfflinePusher("test", { cluster: "mt1" });
    const source = new MainPusherSource(pusher);
    pusher.changeState("connected");
    const message$ = source.select("room", "message");
    const first = listen(message$);
    const channel = pusher.channel("room");
    assert.equal(channel.subscriptionPending, true);
    first.stop();
    await flushStops();
    assert.equal(channel.subscriptionCancelled, true);

    const restarted = listen(message$);
    assert.equal(pusher.channel("room"), channel);
    assert.equal(channel.subscriptionCancelled, false);
    channel.handleEvent({ event: "pusher_internal:subscription_succeeded", data: {} });
    assert.equal(channel.subscribed, true);
    channel.emit("message", "back");
    assert.deepEqual(restarted.values, ["back"]);
    restarted.stop();
    await flushStops();
});

test("sending to a cancelled channel leaves it eligible for cleanup", async t => {
    const connect = t.mock.method(Pusher.prototype, "connect", () => {});
    const failures = [];
    const outgoing$ = Stream.create();
    const source = makePusherDriver("test", { cluster: "mt1" }, failure => failures.push(failure))(outgoing$);
    const pusher = connect.mock.calls[0].this;
    pusher.send_event = () => true;
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    const channelName = "room";
    const receiver = listen(source.select(channelName, "message"));
    receiver.stop();
    await flushStops();

    const payload = { channelName, eventName: "client-message", data: "hello" };
    assert.equal(pusher.channel(channelName).subscriptionCancelled, true);
    outgoing$.shamefullySendNext(payload);
    assert.deepEqual(failures, [{ payload, reason: "channel-not-found" }]);
    pusher.connection.emit("connecting");
    assert.equal(pusher.channel(channelName), undefined);
});

for (const outcome of ["subscription error", "reset", "late acknowledgement"]) {
    test(`a cancelled channel's ${outcome} preserves a same-name replacement`, async t => {
        const pusher = new OfflinePusher("test", { cluster: "mt1" });
        const source = new MainPusherSource(pusher);
        t.after(() => source.dispose());
        pusher.changeState("connected");

        const listener = listen(source.select("room", "message"));
        listener.stop();
        await flushStops();
        const abandoned = pusher.channels.remove("room");
        assert.equal(abandoned.subscriptionCancelled, true);
        const replacement = pusher.subscribe("room");

        if (outcome === "reset") {
            pusher.changeState("connecting");
            pusher.changeState("connected");
        } else if (outcome === "subscription error") {
            abandoned.subscriptionPending = false;
            abandoned.emit("pusher:subscription_error", { error: "Denied" });
        } else {
            abandoned.handleEvent({ event: "pusher_internal:subscription_succeeded", data: {} });
        }

        assert.equal(pusher.channel("room"), replacement);
        assert.equal(replacement.subscriptionCancelled, false);
        replacement.handleEvent({ event: "pusher_internal:subscription_succeeded", data: {} });
        assert.equal(replacement.subscribed, true);
    });
}

test("a listener resumed during connecting keeps its channel for resubscription", async () => {
    const pusher = new OfflinePusher("test", { cluster: "mt1" });
    let resumeOnConnecting;
    pusher.connection.bind("connecting", () => resumeOnConnecting());
    const source = new MainPusherSource(pusher);
    pusher.changeState("connected");

    const abandoned = listen(source.select("abandoned", "message"));
    const resumed$ = source.select("resumed", "message");
    const resumed = listen(resumed$);
    const outbound = listen(source.select("outbound", "message"));
    abandoned.stop();
    resumed.stop();
    source.retainChannel("outbound");
    outbound.stop();
    await flushStops();
    assert.equal(pusher.channel("abandoned").subscriptionCancelled, true);

    const resumedChannel = pusher.channel("resumed");
    assert.equal(resumedChannel.subscriptionCancelled, true);
    let listening;
    resumeOnConnecting = () => {
        assert.equal(resumedChannel.subscriptionPending, false);
        listening = listen(resumed$);
    };
    pusher.sent.length = 0;
    pusher.changeState("connecting");
    pusher.changeState("connected");

    assert.equal(pusher.channel("abandoned"), undefined);
    assert.equal(pusher.channel("resumed"), resumedChannel);
    assert.equal(resumedChannel.subscriptionCancelled, false);
    const subscriptions = pusher.sent
        .filter(([event]) => event === "pusher:subscribe")
        .map(([, data]) => data.channel);
    assert.deepEqual(subscriptions.sort(), ["outbound", "resumed"]);
    resumedChannel.handleEvent({ event: "pusher_internal:subscription_succeeded", data: {} });
    pusher.connection.emit("message", { channel: "resumed", event: "message", data: "back" });
    assert.deepEqual(listening.values, ["back"]);
    listening.stop();
    await flushStops();
});

test("channel creation errors reach the listener only when it starts", t => {
    const pusher = new OfflinePusher("test", { cluster: "mt1" });
    const add = t.mock.method(pusher.channels, "add");
    const subscribe = t.mock.method(pusher, "subscribe");
    const source = new MainPusherSource(pusher);
    const messages$ = source.select("#room", "message");
    assert.equal(add.mock.callCount(), 0);

    const errors = [];
    messages$.addListener({ next: assert.fail, error: error => errors.push(error) });
    assert.equal(add.mock.callCount(), 1);
    assert.match(errors[0]?.message, /Cannot create a channel with name "#room"/);
    assert.equal(errors.length, 1);
    assert.equal(subscribe.mock.callCount(), 0);
    assert.equal(pusher.channel("#room"), undefined);
});

test("selectors started while connecting share one subscription per channel on connection", t => {
    const pusher = new OfflinePusher("test", {
        cluster: "mt1",
        channelAuthorization: {
            customHandler: (_, callback) => callback(null, {auth: "test", channel_data: JSON.stringify({user_id: "ada"})})
        }
    });
    const source = new MainPusherSource(pusher);
    t.after(() => source.dispose());
    pusher.changeState("connecting");
    const subscribe = t.mock.method(pusher, "subscribe");
    const rooms = ["presence-one", "presence-two"];
    const selectors = rooms.flatMap(room => Array.from({length: 2}, () => ({
        room,
        payloads: listen(source.select(room, "client-message")).values,
        events: listen(source.selectWithMetadata(room, "client-message")).values,
        rosters: listen(source.selectMembers(room)).values
    })));
    assert.equal(subscribe.mock.callCount(), 0);
    assert.deepEqual(pusher.sent, []);

    pusher.changeState("connected");
    assert.deepEqual(subscribe.mock.calls.map(call => call.arguments[0]).sort(), rooms);
    assert.deepEqual(pusher.sent.map(([event, data]) => [event, data.channel]).sort(),
        rooms.map(room => ["pusher:subscribe", room]));

    rooms.forEach(room => {
        const channel = pusher.channel(room);
        channel.handleEvent({
            event: "pusher_internal:subscription_succeeded",
            data: {presence: {hash: {ada: "Ada"}, count: 1}}
        });
        channel.handleEvent({event: "client-message", data: room, user_id: "ada"});
    });
    selectors.forEach(({room, payloads, events, rosters}) => {
        assert.deepEqual(payloads, [room]);
        assert.deepEqual(events, [{data: room, metadata: {user_id: "ada"}}]);
        assert.deepEqual(rosters, [[{id: "ada", info: "Ada"}]]);
    });
});

[null, false, 0, ""].forEach(data => {
    test(`both selectors preserve subscription success data ${JSON.stringify(data)}`, t => {
        const authorize = t.mock.fn();
        const pusher = new OfflinePusher("test", {
            cluster: "mt1",
            channelAuthorization: {customHandler: authorize}
        });
        const source = new MainPusherSource(pusher);
        t.after(() => source.dispose());
        pusher.changeState("connected");
        const room = "private-room";
        const payloads = listen(source.select(room, "pusher:subscription_succeeded"));
        const events = listen(source.selectWithMetadata(room, "pusher:subscription_succeeded"));

        authorize.mock.calls[0].arguments[1](null, {auth: "test"});
        pusher.channel(room).handleEvent({event: "pusher_internal:subscription_succeeded", data});

        assert.deepEqual(payloads.values, [data]);
        assert.deepEqual(events.values, [{data, metadata: {}}]);
    });
});

test("selectors share a presence subscription during authorization and acknowledgement", t => {
    const authorize = t.mock.fn();
    const pusher = new OfflinePusher("test", {
        cluster: "mt1",
        channelAuthorization: {customHandler: authorize}
    });
    const source = new MainPusherSource(pusher);
    t.after(() => source.dispose());
    pusher.changeState("connected");
    const subscribe = t.mock.method(pusher, "subscribe");
    const room = "presence-room";
    const startSelectors = () => ({
        payloads: listen(source.select(room, "client-message")).values,
        events: listen(source.selectWithMetadata(room, "client-message")).values,
        rosters: listen(source.selectMembers(room)).values
    });

    const first = listen(source.select(room, "client-message"));
    const authorizing = startSelectors();
    assert.equal(subscribe.mock.callCount(), 1);
    assert.equal(pusher.sent.length, 0);
    authorize.mock.calls[0].arguments[1](null, {auth: "test", channel_data: JSON.stringify({user_id: "ada"})});
    assert.equal(pusher.sent.length, 1);
    const awaitingAck = startSelectors();
    assert.equal(subscribe.mock.callCount(), 1);

    const channel = pusher.channel(room);
    channel.handleEvent({
        event: "pusher_internal:subscription_succeeded",
        data: {presence: {hash: {ada: "Ada"}, count: 1}}
    });
    channel.handleEvent({event: "client-message", data: "Hello", user_id: "ada"});
    assert.deepEqual(first.values, ["Hello"]);
    [authorizing, awaitingAck].forEach(({payloads, events, rosters}) => {
        assert.deepEqual(payloads, ["Hello"]);
        assert.deepEqual(events, [{data: "Hello", metadata: {user_id: "ada"}}]);
        assert.deepEqual(rosters, [[{id: "ada", info: "Ada"}]]);
    });
});

test("a new selector retries after authorization throws synchronously", () => {
    const failure = new Error("Authorization failed");
    let attempts = 0;
    const pusher = new OfflinePusher("test", {
        cluster: "mt1",
        channelAuthorization: {
            customHandler: (_, callback) => {
                if (++attempts === 1) throw failure;
                callback(null, { auth: "test" });
            }
        }
    });
    const source = new MainPusherSource(pusher);
    const channelName = "private-room";
    pusher.changeState("connected");

    const errors = [];
    source.select(channelName, "message").addListener({ error: error => errors.push(error) });
    assert.deepEqual(errors, [failure]);
    assert.equal(pusher.channel(channelName), undefined);

    const retried = listen(source.select(channelName, "message"));
    assert.equal(attempts, 2);
    assert.deepEqual(pusher.sent, [
        ["pusher:subscribe", { auth: "test", channel: channelName, channel_data: undefined }]
    ]);
    const channel = pusher.channel(channelName);
    channel.handleEvent({ event: "pusher_internal:subscription_succeeded", data: {} });
    assert.equal(channel.subscribed, true);
    channel.emit("message", "received");
    assert.deepEqual(retried.values, ["received"]);
    retried.stop();
});

test("authorization failure removes only channels whose pending subscriptions are still cancelled", async () => {
    const authorizations = new Map();
    const pusher = new OfflinePusher("test", {
        cluster: "mt1",
        channelAuthorization: {
            customHandler: ({ channelName }, callback) => authorizations.set(channelName, callback)
        }
    });
    const source = new MainPusherSource(pusher);
    pusher.changeState("connected");

    const abandoned$ = source.select("private-abandoned", "message");
    const resumed$ = source.select("private-resumed", "pusher:subscription_error");
    const outbound$ = source.select("private-outbound", "message");
    const outbound = listen(outbound$);
    source.retainChannel("private-outbound");
    [listen(abandoned$), listen(resumed$), outbound].forEach(listener => listener.stop());
    await flushStops();
    assert.equal(pusher.channel("private-abandoned").subscriptionCancelled, true);

    const resumed = listen(resumed$);
    authorizations.forEach(callback => callback(new Error("Authorization failed"), null));

    assert.equal(pusher.channel("private-abandoned"), undefined);
    assert.deepEqual(resumed.values, [{ type: "AuthError", error: "Authorization failed" }]);
    assert.ok(pusher.channel("private-resumed"));
    assert.ok(pusher.channel("private-outbound"));
    resumed.stop();
    await flushStops();
});

test("outbound use retains the channel after receive teardown", async () => {
    const pusher = createPusher();
    const source = new MainPusherSource(pusher);
    const message$ = source.select("private-room", "message");
    const messages = listen(message$);
    const channel = pusher.channel("private-room");
    source.retainChannel("private-room");

    messages.stop();
    await flushStops();
    assert.equal(pusher.channel("private-room"), channel);
    assert.equal(channel.callbacks.size, 0);

    const restarted = listen(message$);
    assert.equal(pusher.channel("private-room"), channel);
    channel.emit("message", "back");
    assert.deepEqual(restarted.values, ["back"]);
    restarted.stop();
    await flushStops();
});

test("rejects public client events without retaining the channel and sends on authorized channels", async t => {
    const connect = t.mock.method(Pusher.prototype, "connect", () => {});
    const outgoing$ = Stream.create();
    const source = makePusherDriver("test", {
        cluster: "mt1",
        channelAuthorization: {
            customHandler: (_, callback) => callback(null, {auth: "test", channel_data: JSON.stringify({user_id: "alice"})})
        }
    })(outgoing$);
    t.after(() => source.dispose());
    const pusher = connect.mock.calls[0].this;
    const sendEvent = t.mock.method(pusher, "send_event", () => true);
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);

    for (const channelName of ["room", "cache-room", "private-room", "presence-room"]) {
        const receiver = listen(source.select(channelName, "message"));
        const errors = listen(source.selectSendErrors(channelName));
        const channel = pusher.channel(channelName);
        channel.handleEvent({
            event: "pusher_internal:subscription_succeeded",
            data: {presence: {hash: {}, count: 0}}
        });
        assert.equal(channel.subscribed, true);

        const payload = {channelName, eventName: "client-message", data: {}};
        const callsBeforeSend = sendEvent.mock.callCount();
        outgoing$.shamefullySendNext(payload);

        const isPublic = channelName === "room" || channelName === "cache-room";
        assert.deepEqual(errors.values, isPublic ? [{payload, reason: "public-channel"}] : []);
        assert.deepEqual(sendEvent.mock.calls.slice(callsBeforeSend).map(call => call.arguments),
            isPublic ? [] : [[payload.eventName, payload.data, channelName]]);

        receiver.stop();
        await flushStops();
        assert.equal(pusher.channel(channelName), isPublic ? undefined : channel);
        errors.stop();
    }
});

test("releasing visited rooms removes their subscriptions without disconnecting the driver", async t => {
    const connect = t.mock.method(Pusher.prototype, "connect", () => {});
    const outgoing$ = Stream.create();
    const onSendFailure = t.mock.fn();
    const source = makePusherDriver("test", {
        cluster: "mt1",
        channelAuthorization: {customHandler: (_, callback) => callback(null, {auth: "test"})}
    }, onSendFailure)(outgoing$);
    t.after(() => source.dispose());
    const pusher = connect.mock.calls[0].this;
    const sendEvent = t.mock.method(pusher, "send_event", () => true);
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);

    for (const channelName of ["private-first", "private-second", "private-third"]) {
        const receiver = listen(source.select(channelName, "pusher:subscription_succeeded"));
        const channel = pusher.channel(channelName);
        channel.handleEvent({event: "pusher_internal:subscription_succeeded", data: {}});
        assert.deepEqual(receiver.values, [{}]);

        const payload = {channelName, eventName: "client-message", data: "hello"};
        outgoing$.shamefullySendNext(payload);
        receiver.stop();
        await flushStops();
        assert.equal(pusher.channel(channelName), channel);
        outgoing$.shamefullySendNext(payload);
        assert.deepEqual(sendEvent.mock.calls.slice(-2).map(call => call.arguments), [
            ["client-message", "hello", channelName],
            ["client-message", "hello", channelName]
        ]);

        source.releaseOutboundChannel(channelName);
        source.releaseOutboundChannel(channelName);
        assert.deepEqual(pusher.allChannels(), []);
        assert.equal(pusher.connection.state, "connected");
        assert.deepEqual(sendEvent.mock.calls.at(-1).arguments, ["pusher:unsubscribe", {channel: channelName}]);
    }
    assert.equal(onSendFailure.mock.callCount(), 0);
});

test("releasing an isolated channel keeps its active selector receiving until teardown", async () => {
    const pusher = new OfflinePusher("test", {cluster: "mt1"});
    const source = new MainPusherSource(pusher);
    const scoped = source.isolateSource(source, "team");
    const receiver = listen(scoped.selectWithMetadata("private-room", "message"));
    const channelName = "private-team.room";
    const channel = pusher.channel(channelName);
    source.retainChannel(channelName);

    scoped.releaseOutboundChannel("private-room");
    assert.equal(pusher.channel(channelName), channel);
    channel.emit("message", "still listening");
    assert.deepEqual(receiver.values, [{data: "still listening", metadata: {}}]);

    receiver.stop();
    await flushStops();
    assert.equal(pusher.channel(channelName), undefined);
    source.dispose();
});

test("a dotted release name cannot remove nested outbound retention", async t => {
    const connect = t.mock.method(Pusher.prototype, "connect", () => {});
    const outgoing$ = Stream.create();
    const source = makePusherDriver("test", {
        cluster: "mt1",
        channelAuthorization: {customHandler: (_, callback) => callback(null, {auth: "test"})}
    })(outgoing$);
    t.after(() => source.dispose());
    const pusher = connect.mock.calls[0].this;
    const sendEvent = t.mock.method(pusher, "send_event", () => true);
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);

    const team = source.isolateSource(source, "team");
    const chat = team.isolateSource(team, "chat");
    const channelName = "private-team.chat.messages";
    const receiver = listen(chat.select("private-messages", "pusher:subscription_succeeded"));
    const channel = pusher.channel(channelName);
    channel.handleEvent({event: "pusher_internal:subscription_succeeded", data: {}});
    outgoing$.shamefullySendNext({channelName, eventName: "client-message", data: "hello"});
    assert.deepEqual(sendEvent.mock.calls.at(-1).arguments, ["client-message", "hello", channelName]);

    receiver.stop();
    await flushStops();
    assert.equal(pusher.channel(channelName), channel);
    assert.throws(() => team.releaseOutboundChannel("private-chat.messages"),
        /Pusher isolation base channel names must not contain dots/);
    assert.equal(pusher.channel(channelName), channel);

    chat.releaseOutboundChannel("private-messages");
    assert.equal(pusher.channel(channelName), undefined);
    assert.deepEqual(sendEvent.mock.calls.at(-1).arguments, ["pusher:unsubscribe", {channel: channelName}]);
});

test("outbound-only channels have no receive binding and presence listeners get the current snapshot", {timeout: 1000}, async t => {
    const pusher = createPusher();
    const source = new MainPusherSource(pusher);
    pusher.subscribe("outbound");
    source.retainChannel("outbound");
    source.releaseOutboundChannel("outbound");
    assert.equal(pusher.channel("outbound"), undefined);
    const members$ = source.selectMembers("presence-room");
    assert.equal(pusher.channel("presence-room"), undefined);

    const channel = pusher.subscribe("presence-room");
    const unbind = channel.unbind_global;
    let stop;
    t.mock.method(channel, "unbind_global", callback => {
        unbind(callback);
        stop.resolve();
    });
    source.retainChannel("presence-room");
    assert.equal(channel.callbacks.size, 0);
    channel.subscribed = true;

    const members = listen(members$);
    const joined = listen(source.selectMemberAdded("presence-room"));
    const alice = { id: "alice", info: { name: "Alice" } };
    const bob = { id: "bob", info: { name: "Bob" } };
    assert.deepEqual(members.values, [[alice]]);
    assert.equal(channel.callbacks.size, 1);
    channel.members.members.bob = bob.info;
    channel.emit("pusher:member_added", bob);
    assert.deepEqual(members.values, [[alice], [alice, bob]]);
    assert.deepEqual(joined.values, [bob]);

    stop = Promise.withResolvers();
    members.stop();
    joined.stop();
    await stop.promise;
    assert.equal(channel.callbacks.size, 0);

    delete channel.members.members.alice;
    const restarted = listen(members$);
    assert.deepEqual(restarted.values, [[bob]]);
    assert.equal(channel.callbacks.size, 1);
    stop = Promise.withResolvers();
    restarted.stop();
    await stop.promise;
    assert.equal(channel.callbacks.size, 0);
});

test("an authorization error listener can start a fresh subscription and send after it succeeds", t => {
    const connect = t.mock.method(Pusher.prototype, "connect", () => {});
    const authorize = t.mock.fn();
    const outgoing$ = Stream.create();
    const onSendFailure = t.mock.fn();
    const source = makePusherDriver("test", {
        cluster: "mt1",
        channelAuthorization: {customHandler: authorize}
    }, onSendFailure)(outgoing$);
    const pusher = connect.mock.calls[0].this;
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    const sendEvent = t.mock.method(pusher, "send_event", () => true);
    const channelName = "private-room";
    const payload = {channelName, eventName: "client-message", data: "retried"};
    const errors = source.select(channelName, "pusher:subscription_error").subscribe({
        next: () => {
            const retry = source.select(channelName, "pusher:subscription_succeeded").take(1)
                .subscribe({next: () => outgoing$.shamefullySendNext(payload)});
            t.after(() => retry.unsubscribe());
        }
    });
    t.after(() => errors.unsubscribe());

    authorize.mock.calls[0].arguments[1](new Error("First authorization failed"), null);
    assert.equal(authorize.mock.callCount(), 2);
    authorize.mock.calls[1].arguments[1](null, {auth: "test"});
    pusher.channel(channelName).handleEvent({event: "pusher_internal:subscription_succeeded", data: {}});

    assert.deepEqual(sendEvent.mock.calls.map(call => call.arguments), [
        ["pusher:subscribe", {auth: "test", channel: channelName, channel_data: undefined}],
        [payload.eventName, payload.data, channelName]
    ]);
    assert.equal(onSendFailure.mock.callCount(), 0);
});
