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

const dottedScopeError = /Pusher isolation scopes must not contain dots/;

test("source isolation rejects a literal dotted scope and preserves nested channel names", () => {
    const subscriptions = [];
    const source = new MainPusherSource({
        subscribe(channelName) {
            subscriptions.push(channelName);
            return {bind_global() {}};
        }
    });

    assert.throws(() => source.isolateSource(source, "team.chat"), dottedScopeError);
    assert.deepEqual(subscriptions, []);

    const team = source.isolateSource(source, "team");
    const chat = team.isolateSource(team, "chat");
    team.select("messages", "new");
    chat.select("messages", "new");
    chat.selectMembers("presence-members");

    assert.deepEqual(subscriptions, ["team.messages", "team.chat.messages", "presence-team.chat.members"]);
});

test("sink isolation rejects a literal dotted scope before consuming the stream", () => {
    const source = new MainPusherSource({});
    const payload = {channelName: "private-messages", eventName: "client-new", data: {id: 1}};
    const sink = Stream.of(payload);

    assert.throws(() => source.isolateSink(Stream.never(), "team.chat"), dottedScopeError);

    const team = source.isolateSource(source, "team");
    const chatSink = team.isolateSink(sink, "chat");
    const sent = [];
    source.isolateSink(chatSink, "team").subscribe({next: value => sent.push(value)});

    assert.deepEqual(sent, [{...payload, channelName: "private-team.chat.messages"}]);
});
