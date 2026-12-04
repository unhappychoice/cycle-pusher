const assert = require("node:assert/strict");
const {test} = require("node:test");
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
                sent: [],
                subscribed: true,
                members: { members: { alice: { name: "Alice" } } },
                bind_global: callback => callbacks.add(callback),
                unbind_global: callback => callbacks.delete(callback),
                emit: (event, data) => callbacks.forEach(callback => callback(event, data)),
                trigger(event, data) {
                    this.sent.push([event, data]);
                }
            });
        }
        return channels.get(name);
    };
    return {
        connection: { bind() {} },
        channels: { add },
        channel: name => channels.get(name),
        subscribe(name) {
            const channel = add(name);
            channel.cancelled = false;
            return channel;
        },
        unsubscribe(name) {
            const channel = channels.get(name);
            if (channel.pending) channel.cancelled = true;
            else channels.delete(name);
        }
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

test("driver invocations share receive bindings and outbound channel retention", async t => {
    const connect = t.mock.method(Pusher.prototype, "connect", () => {});
    const driver = makePusherDriver("test", { cluster: "mt1" });
    const firstSource = driver(Stream.never());
    const outgoing$ = Stream.create();
    const secondSource = driver(outgoing$);
    assert.notEqual(firstSource, secondSource);
    assert.equal(connect.mock.callCount(), 1);
    const pusher = connect.mock.calls[0].this;

    const first = listen(firstSource.select("room", "message"));
    const second = listen(secondSource.select("room", "message"));
    const channel = pusher.channel("room");
    first.stop();
    await flushStops();
    assert.equal(pusher.channel("room"), channel);
    channel.emit("message", "still listening");
    assert.deepEqual(first.values, []);
    assert.deepEqual(second.values, ["still listening"]);

    second.stop();
    await flushStops();
    assert.equal(pusher.channel("room"), undefined);

    const receiver = listen(firstSource.select("private-room", "message"));
    const outboundChannel = pusher.channel("private-room");
    outboundChannel.subscribed = true;
    const trigger = t.mock.method(outboundChannel, "trigger", () => {});
    outgoing$.shamefullySendNext({
        channelName: "private-room", eventName: "client-message", data: "hello"
    });
    receiver.stop();
    await flushStops();
    assert.equal(pusher.channel("private-room"), outboundChannel);
    assert.deepEqual(trigger.mock.calls.map(call => call.arguments), [["client-message", "hello"]]);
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
    const pusher = createPusher();
    const source = new MainPusherSource(pusher);
    const message$ = source.select("room", "message");
    const first = listen(message$);
    const channel = pusher.channel("room");
    channel.pending = true;
    first.stop();
    await flushStops();
    assert.equal(channel.cancelled, true);
    assert.equal(channel.callbacks.size, 0);

    const restarted = listen(message$);
    assert.equal(pusher.channel("room"), channel);
    assert.equal(channel.cancelled, false);
    assert.equal(channel.callbacks.size, 1);
    channel.emit("message", "back");
    assert.deepEqual(restarted.values, ["back"]);
    restarted.stop();
    await flushStops();
});

test("reconnect drops cancelled pending subscriptions while retaining active channels", async () => {
    const pusher = new OfflinePusher("test", { cluster: "mt1" });
    const source = new MainPusherSource(pusher);
    pusher.changeState("connected");

    const abandoned = listen(source.select("abandoned", "message"));
    const resumed$ = source.select("resumed", "message");
    const resumed = listen(resumed$);
    const outbound = listen(source.select("outbound", "message"));
    abandoned.stop();
    resumed.stop();
    source.send({ channelName: "outbound", eventName: "client-message", data: "hello" });
    outbound.stop();
    await flushStops();
    assert.equal(pusher.channel("abandoned").subscriptionCancelled, true);

    const listening = listen(resumed$);
    pusher.sent.length = 0;
    pusher.changeState("connecting");
    pusher.changeState("connected");

    assert.equal(pusher.channel("abandoned")?.name, undefined);
    const subscriptions = pusher.sent
        .filter(([event]) => event === "pusher:subscribe")
        .map(([, data]) => data.channel);
    assert.deepEqual(subscriptions.sort(), ["outbound", "resumed"]);
    listening.stop();
    await flushStops();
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
    source.send({ channelName: "private-outbound", eventName: "client-message", data: "hello" });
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
    source.send({ channelName: "private-room", eventName: "client-message", data: "one" });

    messages.stop();
    await flushStops();
    assert.equal(pusher.channel("private-room"), channel);
    assert.equal(channel.callbacks.size, 0);
    source.send({ channelName: "private-room", eventName: "client-message", data: "two" });
    assert.deepEqual(channel.sent, [["client-message", "one"], ["client-message", "two"]]);

    const restarted = listen(message$);
    assert.equal(pusher.channel("private-room"), channel);
    channel.emit("message", "back");
    assert.deepEqual(restarted.values, ["back"]);
    restarted.stop();
    await flushStops();
});

test("outbound-only channels have no receive binding and presence listeners get the current snapshot", async () => {
    const pusher = createPusher();
    const source = new MainPusherSource(pusher);
    const members$ = source.selectMembers("presence-room");
    assert.equal(pusher.channel("presence-room"), undefined);

    const channel = pusher.subscribe("presence-room");
    source.send({ channelName: "presence-room", eventName: "client-message", data: "hello" });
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

    members.stop();
    joined.stop();
    await flushStops();
    assert.equal(channel.callbacks.size, 0);

    delete channel.members.members.alice;
    const restarted = listen(members$);
    assert.deepEqual(restarted.values, [[bob]]);
    assert.equal(channel.callbacks.size, 1);
    restarted.stop();
    await flushStops();
    assert.equal(channel.callbacks.size, 0);
});
