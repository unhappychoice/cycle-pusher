const assert = require("node:assert/strict");
const {test} = require("node:test");
const Stream = require("xstream").default;
const {MainPusherSource} = require("../dist/MainPusherSource");

test("isolation scopes selected channels and outgoing payloads", (t) => {
    const subscribe = t.mock.fn();
    const source = new MainPusherSource({
        channels: {add: () => ({bind_global() {}})},
        subscribe
    });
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
