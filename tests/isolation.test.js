const assert = require("node:assert/strict");
const test = require("node:test");
const Stream = require("xstream").default;
const {MainPusherSource} = require("../dist/MainPusherSource");

test("rejects a dotted scope when applying source and sink isolation", () => {
    const source = new MainPusherSource({
        subscribe: () => assert.fail("Unexpected channel subscription"),
    });
    const sink = Stream.create({
        start: () => assert.fail("Unexpected sink subscription"),
        stop: () => {},
    });
    const error = /Pusher isolation scopes must not contain dots/;

    assert.throws(() => source.isolateSource(source, "team.chat"), error);
    assert.throws(() => source.isolateSink(sink, "team.chat"), error);
});

test("preserves ordinary and nested source channel names", () => {
    const subscriptions = [];
    const source = new MainPusherSource({
        subscribe: (channelName) => {
            subscriptions.push(channelName);
            return {bind_global: () => {}};
        },
    });
    const team = source.isolateSource(source, "team");
    const chat = team.isolateSource(team, "chat");

    team.select("messages", "new");
    chat.select("messages", "new");
    chat.selectMembers("presence-members");

    assert.deepEqual(subscriptions, ["team.messages", "team.chat.messages", "presence-team.chat.members"]);
});

test("preserves ordinary and nested sink channel names and payload fields", () => {
    const source = new MainPusherSource({});
    const team = source.isolateSource(source, "team");
    const payload = {channelName: "private-messages", eventName: "client-new", data: "message"};
    const sink = Stream.of(payload);
    const received = [];

    source.isolateSink(sink, "team").addListener({next: (value) => received.push(value)});
    source.isolateSink(team.isolateSink(sink, "chat"), "team")
        .addListener({next: (value) => received.push(value)});

    assert.deepEqual(received, [
        {...payload, channelName: "private-team.messages"},
        {...payload, channelName: "private-team.chat.messages"},
    ]);
});
