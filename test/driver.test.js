const assert = require("node:assert/strict");
const {test} = require("node:test");
const Stream = require("xstream").default;

test("receives matching events and sends only valid client events to the selected channel", (t) => {
    const receive = new Map();
    const trigger = t.mock.fn(eventName => {
        assert.equal(typeof eventName, "string");
        assert.ok(eventName.startsWith("client-"));
    });
    const channels = new Map(["private-chat", "private-other"].map(name => [name, {
        subscribed: true,
        bind_global: listener => receive.set(name, listener),
        unbind_global() {},
        trigger
    }]));

    t.mock.module("pusher-js", {
        defaultExport: class {
            config = {};
            connection = {bind() {}};
            channels = {add: name => channels.get(name)};

            subscribe(name) {
                return channels.get(name);
            }

            channel(name) {
                assert.equal(name, "private-chat");
                return channels.get(name);
            }

            unsubscribe() {}
        }
    });
    const {makePusherDriver} = require("../dist");
    const sink = Stream.create();
    const onSendFailure = t.mock.fn();
    const source = makePusherDriver("test-key", {cluster: "test"}, onSendFailure)(sink);
    const listener = t.mock.fn();
    const otherListener = t.mock.fn();
    const subscription = source.select("private-chat", "client-message").subscribe({next: listener});
    const otherSubscription = source.select("private-other", "client-message").subscribe({next: otherListener});
    t.after(() => {
        subscription.unsubscribe();
        otherSubscription.unsubscribe();
        sink.shamefullySendComplete();
    });

    const data = {text: "hello"};
    const otherData = {text: "elsewhere"};
    receive.get("private-other")("client-message", otherData);
    receive.get("private-chat")("client-typing", {});
    receive.get("private-chat")("client-message", data);

    const invalidPayloads = ["message", 42, null, undefined].map(eventName => ({
        channelName: "private-chat", eventName, data: {}
    }));
    invalidPayloads.forEach(payload => {
        assert.doesNotThrow(() => sink.shamefullySendNext(payload));
    });
    assert.deepEqual(onSendFailure.mock.calls.map(call => call.arguments), invalidPayloads.map(payload => [
        {payload, reason: "invalid-event-name"}
    ]));

    sink.shamefullySendNext({channelName: "private-chat", eventName: "client-message", data});

    assert.deepEqual(listener.mock.calls.map(call => call.arguments), [[data]]);
    assert.deepEqual(otherListener.mock.calls.map(call => call.arguments), [[otherData]]);
    assert.deepEqual(trigger.mock.calls.map(call => call.arguments), [["client-message", data]]);
    assert.equal(onSendFailure.mock.callCount(), invalidPayloads.length);
});
