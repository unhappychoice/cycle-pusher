const assert = require("node:assert/strict");
const {test} = require("node:test");
const {setTimeout: delay} = require("node:timers/promises");
const {MainPusherSource} = require("../dist/MainPusherSource");

function createPusher() {
    const channels = new Map();
    return {
        channel: name => channels.get(name),
        subscribe(name) {
            if (!channels.has(name)) {
                const callbacks = new Set();
                channels.set(name, {
                    callbacks,
                    sent: [],
                    members: { members: { alice: { name: "Alice" } } },
                    bind_global: callback => callbacks.add(callback),
                    unbind_global: callback => callbacks.delete(callback),
                    emit: (event, data) => callbacks.forEach(callback => callback(event, data)),
                    trigger(event, data) {
                        this.sent.push([event, data]);
                    }
                });
            }
            const channel = channels.get(name);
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

function listen(stream) {
    const values = [];
    const subscription = stream.subscribe({ next: value => values.push(value) });
    return { values, stop: () => subscription.unsubscribe() };
}

async function flushStops() {
    // xstream defers producer teardown by one timer per stream layer.
    for (let layer = 0; layer < 5; layer++) await delay(0);
}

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

    source.send({ channelName: "presence-room", eventName: "client-message", data: "hello" });
    const channel = pusher.channel("presence-room");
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
});
