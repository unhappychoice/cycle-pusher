const assert = require("node:assert/strict");
const {test} = require("node:test");
const Stream = require("xstream").default;
const {MainPusherSource} = require("../dist/MainPusherSource");

test("isolation scopes selected channels and outgoing payloads", (t) => {
    const channel = {bind_global() {}, unbind_global() {}};
    const subscribe = t.mock.fn(() => channel);
    const source = new MainPusherSource({
        connection: {bind() {}},
        subscribe,
        channel: () => channel,
        unsubscribe() {}
    });
    const isolated = source.isolateSource(source, "room1");

    const messages$ = isolated.select("messages", "new");
    const members$ = isolated.select("presence-members", "pusher:member_added");
    assert.equal(subscribe.mock.callCount(), 0);
    const messages = messages$.subscribe({next() {}});
    const members = members$.subscribe({next() {}});
    t.after(() => {
        messages.unsubscribe();
        members.unsubscribe();
    });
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
