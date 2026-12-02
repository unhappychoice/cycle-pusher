const assert = require("node:assert/strict");
const {test} = require("node:test");
const Stream = require("xstream").default;

test("isolated sinks skip nullish payloads and send to the scoped channel", (t) => {
    const channel = {bind_global() {}, trigger: t.mock.fn()};
    const channels = new Map();
    const lookup = t.mock.fn(name => channels.get(name));
    class MockPusher {
        subscribe(name) {
            channels.set(name, channel);
            return channel;
        }

        channel = lookup;
    }
    t.mock.module("pusher-js", {exports: {default: {__esModule: true, default: MockPusher}}});

    const {makePusherDriver} = require("../dist");
    const driver = makePusherDriver("test-key", {cluster: "test"});
    const source = driver(Stream.empty());
    source.select("private-room.chat", "client-message");

    const data = {text: "hello"};
    const sink = Stream.of(null, undefined, {channelName: "private-chat", eventName: "client-message", data});
    driver(source.isolateSink(sink, "room"));

    assert.deepEqual(lookup.mock.calls.map(call => call.arguments), [["private-room.chat"]]);
    assert.deepEqual(channel.trigger.mock.calls.map(call => call.arguments), [["client-message", data]]);
});
