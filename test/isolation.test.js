const assert = require("node:assert/strict");
const {test} = require("node:test");
const Stream = require("xstream").default;
const {MainPusherSource} = require("../dist/MainPusherSource");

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

test("the driver sends a scoped payload after nullish sink emissions", (t) => {
    const trigger = t.mock.fn();
    const channel = {bind_global() {}, trigger};
    const channels = new Map();
    t.mock.module("pusher-js", {
        exports: {
            default: class {
                subscribe(name) {
                    channels.set(name, channel);
                    return channel;
                }

                channel(name) {
                    return channels.get(name);
                }
            }
        }
    });

    const {makePusherDriver} = require("../dist");
    const driver = makePusherDriver("test-key", {cluster: "test"});
    const source = driver(Stream.empty());
    source.select("private-room1.messages", "client-new");

    const data = {text: "hello"};
    const sink = Stream.of(null, undefined, {channelName: "private-messages", eventName: "client-new", data});
    driver(source.isolateSink(sink, "room1"));

    assert.deepEqual(trigger.mock.calls.map(call => call.arguments), [["client-new", data]]);
});
