const assert = require("node:assert/strict");
const {test} = require("node:test");
const Stream = require("xstream").default;
const {MainPusherSource} = require("../dist/MainPusherSource");

const setup = () => {
    const subscriptions = [];
    const source = new MainPusherSource({
        subscribe(channelName) {
            subscriptions.push(channelName);
            return {bind_global() {}};
        }
    });
    return {source, subscriptions};
};

const typeChange = /Isolation scope .* changes the channel type/;

[
    ["private-room", "messages"],
    ["private-encrypted-room", "messages"],
    ["presence-room", "messages"],
    ["encrypted-room", "private-messages"]
].forEach(([scope, channelName]) => {
    test(`rejects ${scope} for ${channelName} on both paths`, async () => {
        const {source, subscriptions} = setup();
        const isolated = source.isolateSource(source, scope);
        assert.throws(() => isolated.select(channelName, "new"), typeChange);
        assert.deepEqual(subscriptions, []);

        const sink = source.isolateSink(Stream.of({channelName, eventName: "new"}), scope);
        await assert.rejects(new Promise((resolve, reject) => {
            sink.subscribe({next: resolve, error: reject, complete: resolve});
        }), typeChange);
    });
});

[
    ["room1", "messages", "room1.messages"],
    ["room1", "presence-members", "presence-room1.members"],
    ["room1", "private-messages", "private-room1.messages"],
    ["private-room", "private-encrypted-messages", "private-encrypted-private-room.messages"],
    ["private-room", "presence-members", "presence-private-room.members"]
].forEach(([scope, channelName, scopedName]) => {
    test(`maps ${channelName} to ${scopedName} on both paths`, async () => {
        const {source, subscriptions} = setup();
        source.isolateSource(source, scope).select(channelName, "new");
        assert.deepEqual(subscriptions, [scopedName]);

        const payload = {channelName, eventName: "new", data: {text: "hello"}};
        const sink = source.isolateSink(Stream.of(payload), scope);
        const actual = await new Promise((resolve, reject) => {
            sink.subscribe({next: resolve, error: reject});
        });
        assert.deepEqual(actual, {...payload, channelName: scopedName});
    });
});

test("isolation scopes selected channels and outgoing payloads", (t) => {
    const subscribe = t.mock.fn(() => ({bind_global() {}}));
    const source = new MainPusherSource({subscribe});
    const isolated = source.isolateSource(source, "room1");

    isolated.select("messages", "new");
    isolated.select("presence-members", "pusher:member_added");
    assert.deepEqual(subscribe.mock.calls.map(call => call.arguments), [
        ["room1.messages"],
        ["presence-room1.members"]
    ]);

    const payload = {channelName: "private-messages", eventName: "client-new", data: {}};
    const next = t.mock.fn();
    isolated.isolateSink(Stream.of(payload), "room1").addListener({next});
    assert.deepEqual(next.mock.calls.map(call => call.arguments), [
        [{...payload, channelName: "private-room1.messages"}]
    ]);
    assert.equal(payload.channelName, "private-messages");
});
