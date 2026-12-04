const assert = require("node:assert/strict");
const {test} = require("node:test");
const Stream = require("xstream").default;
const {MainPusherSource} = require("../dist/MainPusherSource");

const setup = () => {
    const subscriptions = [];
    const source = new MainPusherSource({
        connection: {state: "connecting", bind() {}},
        channels: {add: () => ({bind_global() {}})},
        subscribe: channelName => subscriptions.push(channelName)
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
    const subscribe = t.mock.fn();
    const source = new MainPusherSource({
        connection: {bind() {}},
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

const dottedScopeError = /Pusher isolation scopes must not contain dots/;

test("source isolation rejects a literal dotted scope and preserves nested channel names", () => {
    const subscriptions = [];
    const source = new MainPusherSource({
        connection: {state: "connecting", bind() {}},
        channels: {add: () => ({bind_global() {}})},
        subscribe(channelName) {
            subscriptions.push(channelName);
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
    const source = new MainPusherSource({connection: {state: "connecting", bind() {}}});
    const payload = {channelName: "private-messages", eventName: "client-new", data: {id: 1}};
    const sink = Stream.of(payload);

    assert.throws(() => source.isolateSink(Stream.never(), "team.chat"), dottedScopeError);

    const team = source.isolateSource(source, "team");
    const chatSink = team.isolateSink(sink, "chat");
    const sent = [];
    source.isolateSink(chatSink, "team").subscribe({next: value => sent.push(value)});

    assert.deepEqual(sent, [{...payload, channelName: "private-team.chat.messages"}]);
});

test("the driver sends a scoped payload after nullish sink emissions", (t) => {
    const trigger = t.mock.fn();
    const channel = {subscribed: true, bind_global() {}, trigger};
    const channels = new Map();
    t.mock.module("pusher-js", {
        exports: {
            default: class {
                connection = {state: "connected", bind() {}};
                channels = {add: name => { channels.set(name, channel); return channel; }};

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
    const sink = Stream.create();
    const source = driver(sink);
    source.select("private-room1.messages", "client-new");

    const data = {text: "hello"};
    const payload$ = Stream.of(null, undefined, {channelName: "private-messages", eventName: "client-new", data});
    source.isolateSink(payload$, "room1").addListener({next: payload => sink.shamefullySendNext(payload)});

    assert.deepEqual(trigger.mock.calls.map(call => call.arguments), [["client-new", data]]);
});
