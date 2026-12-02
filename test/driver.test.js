const assert = require("node:assert/strict");
const {test} = require("node:test");
const Stream = require("xstream").default;

test("receives only matching events and sends sink payloads to the selected channel", (t) => {
    const receive = new Map();
    const connection = {state: "connecting", bind() {}};
    const trigger = t.mock.fn(() => true);
    const channels = new Map(["private-chat", "private-other"].map(name => [name, {
        subscribed: false,
        bind_global: listener => receive.set(name, listener),
        trigger
    }]));

    t.mock.module("pusher-js", {
        exports: {
            default: class {
                connection = connection;

                subscribe(name) {
                    return channels.get(name);
                }

                channel(name) {
                    assert.equal(name, "private-chat");
                    return channels.get(name);
                }
            }
        }
    });
    const {makePusherDriver} = require("../dist");
    const sink = Stream.create();
    const source = makePusherDriver("test-key", {cluster: "test"})(sink);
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
    sink.shamefullySendNext({channelName: "private-chat", eventName: "client-message", data});

    assert.deepEqual(listener.mock.calls.map(call => call.arguments), [[data]]);
    assert.deepEqual(otherListener.mock.calls.map(call => call.arguments), [[otherData]]);
    assert.equal(trigger.mock.calls.length, 0);
    connection.state = "connected";
    channels.get("private-chat").subscribed = true;
    receive.get("private-chat")("pusher:subscription_succeeded");
    assert.deepEqual(trigger.mock.calls.map(call => call.arguments), [["client-message", data]]);
});
