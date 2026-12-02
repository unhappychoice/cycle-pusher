const assert = require("node:assert/strict");
const {test} = require("node:test");
const Stream = require("xstream").default;

test("skips nullish isolated sink emissions and triggers the scoped channel once", (t) => {
    const channels = new Map();
    const trigger = t.mock.fn();
    t.mock.module("pusher-js", {
        exports: {
            default: class {
                subscribe(name) {
                    const channel = {bind_global() {}, trigger};
                    channels.set(name, channel);
                    return channel;
                }

                channel(name) {
                    assert.equal(name, "private-room1.chat");
                    return channels.get(name);
                }
            }
        }
    });

    const {makePusherDriver} = require("../dist");
    const driver = makePusherDriver("test-key", {cluster: "test"});
    const source = driver(Stream.empty());
    source.select("private-room1.chat", "client-message");

    const data = {text: "hello"};
    const sink = Stream.of(null, undefined, {channelName: "private-chat", eventName: "client-message", data});
    driver(source.isolateSink(sink, "room1"));

    assert.deepEqual(trigger.mock.calls.map(call => call.arguments), [["client-message", data]]);
});
