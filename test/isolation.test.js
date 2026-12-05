const assert = require("node:assert/strict");
const {test} = require("node:test");
const Stream = require("xstream").default;
const {MainPusherSource} = require("../dist/MainPusherSource");

const setup = () => {
    const subscriptions = [];
    const source = new MainPusherSource({
        connection: {bind() {}},
        subscribe(channelName) {
            subscriptions.push(channelName);
        },
        channels: {add: () => ({bind_global() {}})}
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
        const stream = source.isolateSource(source, scope).select(channelName, "new");
        assert.deepEqual(subscriptions, []);
        stream.addListener({});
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
    const channel = {bind_global() {}, unbind_global() {}};
    const subscribe = t.mock.fn(() => channel);
    const source = new MainPusherSource({
        connection: {bind() {}},
        subscribe,
        channels: {add: () => channel},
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

const dottedScopeError = /Pusher isolation scopes must not contain dots/;
const dottedChannelError = /Pusher isolation base channel names must not contain dots/;

test("isolated selectors reject dotted base names before subscribing", () => {
    const {source, subscriptions} = setup();
    const team = source.isolateSource(source, "team");
    const chat = team.isolateSource(team, "chat");

    assert.throws(() => team.select("private-chat.messages", "new"), dottedChannelError);
    assert.throws(() => team.selectWithMetadata("private-chat.messages", "new"), dottedChannelError);
    assert.throws(() => team.selectMembers("presence-chat.members"), dottedChannelError);
    assert.throws(() => team.selectMemberAdded("presence-chat.members"), dottedChannelError);
    assert.throws(() => team.selectMemberRemoved("presence-chat.members"), dottedChannelError);
    assert.throws(() => chat.select("private-encrypted-chat.messages", "new"), dottedChannelError);
    assert.deepEqual(subscriptions, []);

    chat.select("private-messages", "new").addListener({});
    assert.deepEqual(subscriptions, ["private-team.chat.messages"]);
});

test("isolated sinks reject dotted base names before forwarding a payload", async () => {
    const {source} = setup();
    const payload = {channelName: "private-chat.messages", eventName: "client-new", data: {}};
    const sink = source.isolateSink(Stream.of(payload), "team");

    await assert.rejects(new Promise((resolve, reject) => {
        sink.subscribe({next: resolve, error: reject, complete: resolve});
    }), dottedChannelError);
});

test("source isolation rejects a literal dotted scope and preserves nested channel names", () => {
    const subscriptions = new Set();
    const source = new MainPusherSource({
        connection: {bind() {}},
        channels: {add: () => ({bind_global() {}})},
        channel: () => undefined,
        subscribe: channelName => subscriptions.add(channelName)
    });

    assert.throws(() => source.isolateSource(source, "team.chat"), dottedScopeError);
    assert.equal(subscriptions.size, 0);

    const team = source.isolateSource(source, "team");
    const chat = team.isolateSource(team, "chat");
    const streams = [
        team.select("messages", "new"),
        chat.select("messages", "new"),
        chat.selectMembers("presence-members")
    ];
    assert.equal(subscriptions.size, 0);
    streams.forEach(stream => stream.addListener({}));

    assert.deepEqual([...subscriptions], ["team.messages", "team.chat.messages", "presence-team.chat.members"]);
});

test("sink isolation rejects a literal dotted scope before consuming the stream", () => {
    const source = new MainPusherSource({connection: {bind() {}}});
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
    const channel = {subscribed: true, bind_global() {}, unbind_global() {}, trigger};
    t.mock.module("pusher-js", {
        defaultExport: class {
            config = {};
            connection = {bind() {}};
            channelMap = new Map();

            channels = {
                add: name => {
                    this.channelMap.set(name, channel);
                    return channel;
                }
            };

            subscribe(name) {
                return this.channels.add(name);
            }

            channel(name) {
                return this.channelMap.get(name);
            }
        }
    });

    const {makePusherDriver} = require("../dist");
    const driver = makePusherDriver("test-key", {cluster: "test"});
    const outgoing$ = Stream.create();
    const source = driver(outgoing$);
    const receive = source.select("private-room1.messages", "client-new").subscribe({});
    t.after(() => receive.unsubscribe());

    const data = {text: "hello"};
    const sink = Stream.of(null, undefined, {channelName: "private-messages", eventName: "client-new", data});
    source.isolateSink(sink, "room1").addListener({
        next: payload => outgoing$.shamefullySendNext(payload)
    });

    assert.deepEqual(trigger.mock.calls.map(call => call.arguments), [["client-new", data]]);
});
