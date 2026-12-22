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
    ["encrypted-room", "private-messages"],
    ["cache-room1", "location"],
    ["cache-room1", "private-location"],
    ["cache-room1", "private-encrypted-location"],
    ["cache-room1", "presence-location"]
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
    ["private-room", "presence-members", "presence-private-room.members"],
    ["room1", "cache-location", "cache-room1.location"],
    ["room1", "private-cache-location", "private-cache-room1.location"],
    ["room1", "private-encrypted-cache-location", "private-encrypted-cache-room1.location"],
    ["room1", "presence-cache-location", "presence-cache-room1.location"]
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
        assert.partialDeepStrictEqual(actual, {...payload, channelName: scopedName});
    });
});

test("sink isolation stops checking prefixes after the first match", (t) => {
    const {source} = setup();
    const channelName = Object("private-encrypted-cache-location");
    const startsWith = t.mock.method(channelName, "startsWith");
    const sink = source.isolateSink(Stream.of({channelName, eventName: "new"}), "room1");
    const next = t.mock.fn();
    sink.addListener({next});

    assert.deepEqual(startsWith.mock.calls.map(call => call.arguments), [["private-encrypted-cache-"]]);
    assert.equal(next.mock.calls[0].arguments[0].channelName, "private-encrypted-cache-room1.location");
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
    assert.partialDeepStrictEqual(next.mock.calls.map(call => call.arguments), [
        [{...payload, channelName: "private-room1.messages"}]
    ]);
    assert.equal(payload.channelName, "private-messages");
});

const dottedScopeError = /Pusher isolation scopes must not contain dots/;
const dottedChannelError = /Pusher isolation base channel names must not contain dots/;

[["team"], ["team.chat"]].forEach(scope => {
    test(`both isolation hooks reject ${JSON.stringify(scope)} before subscribing`, (t) => {
        const {source, subscriptions} = setup();
        const start = t.mock.fn();
        const sink = Stream.create({start, stop() {}});
        const scopeError = /Pusher isolation scopes must be strings/;

        assert.throws(() => source.isolateSource(source, scope), scopeError);
        assert.throws(() => source.isolateSink(sink, scope), scopeError);
        assert.deepEqual(subscriptions, []);
        assert.equal(start.mock.callCount(), 0);
    });
});

test("isolated selectors reject dotted base names before subscribing", () => {
    const {source, subscriptions} = setup();
    const team = source.isolateSource(source, "team");
    const chat = team.isolateSource(team, "chat");

    assert.throws(() => team.select("private-chat.messages", "new"), dottedChannelError);
    assert.throws(() => team.selectWithMetadata("private-chat.messages", "new"), dottedChannelError);
    assert.throws(() => team.selectSendErrors("private-chat.messages"), dottedChannelError);
    assert.throws(() => team.selectMembers("presence-chat.members"), dottedChannelError);
    assert.throws(() => team.selectMemberAdded("presence-chat.members"), dottedChannelError);
    assert.throws(() => team.selectMemberRemoved("presence-chat.members"), dottedChannelError);
    assert.throws(() => chat.select("private-encrypted-chat.messages", "new"), dottedChannelError);
    assert.deepEqual(subscriptions, []);

    chat.select("private-messages", "new").addListener({});
    assert.deepEqual(subscriptions, ["private-team.chat.messages"]);
});

test("nested isolation preserves copied payloads and rejects literal dotted base names", async () => {
    const {source, subscriptions} = setup();
    const team = source.isolateSource(source, "team");
    const chat = team.isolateSource(team, "chat");
    const channelName = "private-cache-messages";
    const scopedName = "private-cache-team.chat.messages";
    const literalName = "private-cache-chat.messages";
    const payload = {channelName, eventName: "client-new", data: {}};

    assert.throws(() => team.select(literalName, "new"), dottedChannelError);
    assert.deepEqual(subscriptions, []);
    chat.select(channelName, "new").addListener({});
    assert.deepEqual(subscriptions, [scopedName]);

    const literalSink = source.isolateSink(Stream.of({...payload, channelName: literalName}), "team");
    await assert.rejects(new Promise((resolve, reject) => {
        literalSink.subscribe({next: resolve, error: reject, complete: resolve});
    }), dottedChannelError);

    const data = {edited: true};
    const copiedSink = team.isolateSink(Stream.of(payload), "chat").map(child => ({...child, data}));
    const nestedSink = source.isolateSink(copiedSink, "team");
    const sent = await new Promise((resolve, reject) => {
        nestedSink.subscribe({next: resolve, error: reject});
    });
    assert.partialDeepStrictEqual(sent, {...payload, channelName: subscriptions[0], data});

    const renamedSink = copiedSink.map(child => ({...child, channelName: "private-cache-other.messages"}));
    await assert.rejects(new Promise((resolve, reject) => {
        source.isolateSink(renamedSink, "team").subscribe({next: resolve, error: reject, complete: resolve});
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

    assert.partialDeepStrictEqual(sent, [{...payload, channelName: "private-team.chat.messages"}]);
});

test("the driver sends getter-backed payloads through root and isolated sinks", (t) => {
    const trigger = t.mock.fn();
    t.mock.method(require("../dist/network"), "createPusherClient", () => ({
        socket: new class {
            config = {};
            connection = {state: "connected", connection: {bind() {}, unbind() {}}, bind() {}};
            channelMap = new Map();

            channels = {
                add: name => {
                    const channel = {
                        subscribed: true,
                        bind_global() {},
                        unbind_global() {},
                        bind() {},
                        trigger: (eventName, data) => trigger(name, eventName, data)
                    };
                    this.channelMap.set(name, channel);
                    return channel;
                }
            };

            subscribe(name) {
                return this.channels.add(name);
            }

            unsubscribe(name) {
                this.channelMap.delete(name);
            }

            channel(name) {
                return this.channelMap.get(name);
            }
        }(),
        dispose() {}
    }));

    const {makePusherDriver} = require("../dist");
    const driver = makePusherDriver("test-key", {cluster: "test"});
    const outgoing$ = Stream.create();
    const source = driver(outgoing$);
    const data = {text: "hello"};
    class Payload {
        get channelName() { return "private-messages"; }
        get eventName() { return "client-new"; }
        get data() { return data; }
    }
    const root = source.select("private-messages", "client-new").subscribe({});
    t.after(() => root.unsubscribe());
    outgoing$.shamefullySendNext(new Payload());
    const receive = source.select("private-room1.messages", "client-new").subscribe({});
    t.after(() => receive.unsubscribe());
    const sink = Stream.of(null, undefined, new Payload());
    source.isolateSink(sink, "room1").addListener({
        next: payload => outgoing$.shamefullySendNext(payload)
    });

    assert.deepEqual(trigger.mock.calls.map(call => call.arguments), [
        ["private-messages", "client-new", data],
        ["private-room1.messages", "client-new", data]
    ]);
});
