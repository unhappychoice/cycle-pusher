const assert = require("node:assert/strict");
const {test} = require("node:test");
const {setTimeout: delay} = require("node:timers/promises");
const Stream = require("xstream").default;
const {MainPusherSource} = require("../dist/MainPusherSource");

function makeSource() {
    const channels = new Map();
    const add = name => {
        const existing = channels.get(name);
        if (existing) return existing;
        const callbacks = new Map();
        let globalCallback;
        const channel = {
            callbacks,
            subscribed: false,
            members: { members: {} },
            bind_global(callback) {
                assert.equal(globalCallback, undefined);
                globalCallback = callback;
            },
            unbind_global(callback) {
                assert.equal(globalCallback, callback);
                globalCallback = undefined;
            },
            bind(eventName, callback) {
                assert.equal(callbacks.has(eventName), false);
                callbacks.set(eventName, callback);
            },
            unbind(eventName, callback) {
                assert.strictEqual(callbacks.get(eventName), callback);
                callbacks.delete(eventName);
            },
            emit(eventName, data, metadata) {
                globalCallback?.(eventName, data);
                callbacks.get(eventName)?.(data, metadata);
            }
        };
        channels.set(name, channel);
        return channel;
    };
    const source = new MainPusherSource({
        connection: {bind() {}, unbind() {}},
        channels: {add},
        subscribe: add,
        unsubscribe: name => channels.delete(name),
        channel: name => channels.get(name)
    });
    return { source, channels };
}

function observe(stream) {
    const values = [];
    const subscription = stream.subscribe({ next: value => values.push(value) });
    return { values, subscription };
}

test("rejects inherited property names before subscribing", t => {
    const add = t.mock.fn();
    const subscribe = t.mock.fn();
    const source = new MainPusherSource({connection: {bind() {}}, channels: {add}, subscribe});

    ["constructor", "__proto__", "toString"].forEach(name => {
        assert.throws(() => source.select(name, "message"), {
            message: `Invalid channel name "${name}": it conflicts with an inherited property.`
        });
    });
    assert.equal(add.mock.callCount(), 0);
    assert.equal(subscribe.mock.callCount(), 0);
});

test("subscribes and delivers events using the final scoped channel name", () => {
    const {source, channels} = makeSource();
    const scoped = source.isolateSource(source, "room");
    const messages = observe(scoped.select("constructor", "message"));

    assert.deepEqual([...channels.keys()], ["room.constructor"]);
    channels.get("room.constructor").emit("message", "received");
    assert.deepEqual(messages.values, ["received"]);
});

test("ignores other events on the same channel with a single selector", () => {
    const {source, channels} = makeSource();
    const messages = observe(source.select("channel1", "event1"));
    const channel = channels.get("channel1");

    channel.emit("event2", {message: "unrelated"});
    channel.emit("event1", {message: "received"});

    assert.deepEqual(messages.values, [{message: "received"}]);
});

test("dispatches only to matching selectors without evaluating filters", t => {
    const {source, channels} = makeSource();
    const filter = Stream.prototype.filter;
    const predicate = t.mock.fn();
    t.mock.method(Stream.prototype, "filter", function (matches) {
        return filter.call(this, event => {
            predicate();
            return matches(event);
        });
    });

    const first = observe(source.select("room", "message"));
    const second = observe(source.select("room", "message"));
    channels.get("room").emit("message", 1);

    const otherEvent = observe(source.select("room", "typing"));
    const otherChannels = Array.from({ length: 100 }, (_, index) =>
        observe(source.select("room-" + index, "message"))
    );
    channels.get("room").emit("message", 2);
    channels.get("room").emit("typing", false);

    assert.deepEqual(first.values, [1, 2]);
    assert.deepEqual(second.values, [1, 2]);
    assert.deepEqual(otherEvent.values, [false]);
    assert.ok(otherChannels.every(({values}) => values.length === 0));
    assert.equal(predicate.mock.callCount(), 0);
});

test("starts and stops matching selectors with one registry operation each and no traversal", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const {source} = makeSource();
    const count = 1000;
    const selectors = Array.from({length: count}, () => source.select("room", "update"));
    const first = observe(selectors[0]);
    const events = source.channelState.receivers.get("room").events;
    const registry = events.get("update");
    const add = t.mock.method(registry.active, "add");
    const remove = t.mock.method(registry.active, "delete");
    const iterate = t.mock.method(registry.active, Symbol.iterator);
    const forEach = t.mock.method(registry.active, "forEach");

    const rest = selectors.slice(1).map(observe);
    assert.strictEqual(events.get("update"), registry);
    assert.equal(registry.size, count);
    [first, ...rest].forEach(({subscription}) => subscription.unsubscribe());
    t.mock.timers.runAll();

    assert.equal(add.mock.callCount(), count - 1);
    assert.equal(remove.mock.callCount(), count);
    assert.equal(iterate.mock.callCount(), 0);
    assert.equal(forEach.mock.callCount(), 0);
    assert.equal(registry.size, 0);
    assert.equal(events.has("update"), false);
});

for (const [scenario, select] of [
    ["send errors", source => source.selectSendErrors("private-room")],
    ["one roster", source => source.selectMembers("presence-room")],
    ["distinct rosters", (source, index) => source.selectMembers(`presence-room-${index}`)]
]) {
    test(`bulk selector teardown takes linear listener work for ${scenario}`, t => {
        t.mock.timers.enable({apis: ["setTimeout"]});
        const {source, channels} = makeSource();
        const count = 128;
        const subscriptions = Array.from({length: count}, (_, index) => select(source, index).subscribe({}));
        const remove = Stream.prototype._remove;
        let work = 0;
        t.mock.method(Stream.prototype, "_remove", function (listener) {
            // xstream searches up to the removed slot and shifts the remaining suffix.
            work += this._ils.length;
            return remove.call(this, listener);
        });

        subscriptions.reverse().forEach(subscription => subscription.unsubscribe());
        t.mock.timers.runAll();

        assert.ok(work >= count && work <= 8 * count, `${work} listener slots for ${count} selectors`);
        assert.equal(source.sendErrors.size, 0);
        assert.equal(source.channelState.memberStreams.size, 0);
        assert.equal(channels.size, 0);
    });
}

test("delivers repeated events without copying the listener array for a single observer", t => {
    const {source, channels} = makeSource();
    const messages = source.select("room", "message");
    const {values} = observe(messages);
    const slice = t.mock.fn(Array.prototype.slice);
    messages._ils.slice = slice;
    const room = channels.get("room");

    for (let index = 0; index < 10000; index++) room.emit("message", index);

    assert.equal(values.length, 10000);
    assert.equal(slice.mock.callCount(), 0);
});

test("snapshots the original listener before a debug listener replaces it", () => {
    const {source, channels} = makeSource();
    const messages = source.select("room", "message");
    const deliveries = [];
    const first = messages.subscribe({next: value => deliveries.push(["first", value])});
    messages.setDebugListener({
        next(value) {
            deliveries.push(["debug", value]);
            if (value === 1) {
                first.unsubscribe();
                messages.addListener({next: data => deliveries.push(["second", data])});
            }
        }
    });

    const room = channels.get("room");
    room.emit("message", 1);
    room.emit("message", 2);

    assert.deepEqual(deliveries, [["debug", 1], ["first", 1], ["debug", 2], ["second", 2]]);
});

test("reuses dispatch snapshots until selector membership changes", t => {
    const {source, channels} = makeSource();
    observe(source.select("room", "message"));
    const room = channels.get("room");
    const registry = source.channelState.receivers.get("room").events.get("message");

    const {mock} = t.mock.method(registry, "snapshot");

    room.emit("message", 0);
    const snapshot = mock.calls[0].result;
    assert.equal(snapshot.length, 1);
    room.emit("message", 1);
    assert.strictEqual(mock.calls[1].result, snapshot);

    observe(source.select("room", "message"));
    room.emit("message", 2);
    assert.notStrictEqual(mock.calls[2].result, snapshot);
    assert.equal(mock.calls[2].result.length, 2);
});

test("preserves dispatch order and membership across callback changes and nested dispatches", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const {source, channels} = makeSource();
    const deliveries = [];
    source.select("room", "message").addListener({
        next(value) {
            deliveries.push(["first", value]);
            if (value === "outer") {
                second.unsubscribe();
                t.mock.timers.runAll();
                source.select("room", "message").addListener({
                    next: value => deliveries.push(["third", value])
                });
                room.emit("message", "nested");
            }
        }
    });
    const second$ = source.select("room", "message");
    const second = second$.subscribe({next() {}});
    // Observe deliveries to the stream even after its subscriber is removed.
    second$.setDebugListener({next: value => deliveries.push(["second", value])});
    const room = channels.get("room");

    room.emit("message", "outer");
    room.emit("message", "later");
    assert.deepEqual(deliveries, [
        ["first", "outer"],
        ["first", "nested"], ["third", "nested"],
        ["second", "outer"],
        ["first", "later"], ["third", "later"]
    ]);
});

for (const existing of [false, true]) {
    test(`snapshots both selectors before nested dispatch (existing metadata selector: ${existing})`, () => {
        const {source, channels} = makeSource();
        const metadata = () => observe(source.selectWithMetadata("room", "message")).values;
        const original = existing && metadata();
        let payloads;
        let events;
        source.select("room", "message").addListener({
            next(value) {
                if (value !== "outer") return;
                payloads = observe(source.select("room", "message")).values;
                events = metadata();
                room.emit("message", "nested", {user_id: "bob"});
            }
        });
        const room = channels.get("room");

        room.emit("message", "outer", {user_id: "alice"});

        const nested = {data: "nested", metadata: {user_id: "bob"}};
        assert.deepEqual(payloads, ["nested"]);
        assert.deepEqual(events, [nested]);
        if (existing) assert.deepEqual(original, [nested, {data: "outer", metadata: {user_id: "alice"}}]);
    });
}

test("restarts a selector after its last listener unsubscribes", async () => {
    const {source, channels} = makeSource();
    const messages = source.select("room", "message");
    const first = observe(messages);
    const firstChannel = channels.get("room");
    first.subscription.unsubscribe();
    await delay(0);
    assert.equal(channels.has("room"), false);
    firstChannel.emit("message", "missed");
    assert.deepEqual(first.values, []);

    const second = observe(messages);
    channels.get("room").emit("message", "received");
    assert.deepEqual(first.values, []);
    assert.deepEqual(second.values, ["received"]);
});

test("emits the presence roster on subscription and membership changes", () => {
    const {source, channels} = makeSource();
    const members = observe(source.selectMembers("presence-room"));
    const added = observe(source.selectMemberAdded("presence-room"));
    const removed = observe(source.selectMemberRemoved("presence-room"));
    const room = channels.get("presence-room");
    const alice = { id: "alice", info: { name: "Alice" } };
    const bob = { id: "bob", info: { name: "Bob" } };

    assert.deepEqual(members.values, []);
    room.subscribed = true;
    room.members.members.alice = alice.info;
    room.emit("pusher:subscription_succeeded", room.members);

    const lateMembers = observe(source.selectMembers("presence-room"));
    assert.deepEqual(lateMembers.values, [[alice]]);
    room.emit("message", {});
    room.members.members.bob = bob.info;
    room.emit("pusher:member_added", bob);
    delete room.members.members.alice;
    room.emit("pusher:member_removed", alice);

    assert.deepEqual(members.values, [[alice], [alice, bob], [bob]]);
    assert.deepEqual(lateMembers.values, members.values);
    assert.deepEqual(added.values, [bob]);
    assert.deepEqual(removed.values, [alice]);
});

test("delivers presence events to roster and event selectors in listener order", () => {
    [true, false].forEach(rosterFirst => {
        const {source, channels} = makeSource();
        const name = "presence-room";
        const members$ = source.selectMembers(name);
        const added$ = source.selectMemberAdded(name);
        const notifications = [];
        const subscribe = (stream, label) => stream.addListener({ next: () => notifications.push(label) });

        if (rosterFirst) {
            subscribe(members$, "roster");
            subscribe(added$, "added");
        } else {
            subscribe(added$, "added");
            subscribe(members$, "roster");
        }

        const room = channels.get(name);
        const alice = { id: "alice", info: { name: "Alice" } };
        room.subscribed = true;
        room.members.members.alice = alice.info;
        room.emit("pusher:member_added", alice);

        assert.deepEqual(notifications, rosterFirst ? ["roster", "added"] : ["added", "roster"]);
        assert.deepEqual(observe(members$).values, [[alice]]);
    });
});

test("observes membership changes triggered during the initial roster notification", () => {
    const {source, channels} = makeSource();
    const members$ = source.selectMembers("presence-room");
    const bootstrap = observe(source.select("presence-room", "bootstrap"));
    const room = channels.get("presence-room");
    const alice = { id: "alice", info: { name: "Alice" } };
    room.subscribed = true;
    bootstrap.subscription.unsubscribe();
    const rosters = [];

    members$.addListener({
        next(roster) {
            rosters.push(roster);
            if (roster.length === 0) {
                room.members.members.alice = alice.info;
                room.emit("pusher:member_added", alice);
            }
        }
    });

    assert.deepEqual(rosters, [[], [alice]]);
    assert.deepEqual(observe(members$).values, [[alice]]);
});

test("exposes sender IDs from scoped presence events alongside payload-only selectors", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const {source, channels} = makeSource();
    const scoped = source.isolateSource(source, "room1");
    const events = observe(scoped.selectWithMetadata("presence-chat", "client-typing"));
    const payloads = observe(scoped.select("presence-chat", "client-typing"));

    assert.deepEqual([...channels.keys()], ["presence-room1.chat"]);
    const channel = channels.get("presence-room1.chat");
    const data = {typing: true, user_id: "payload-id"};
    channel.emit("client-other", data, {user_id: "alice"});
    channel.emit("client-typing", data, {user_id: "alice", extra: true});
    channel.emit("client-typing", false, {});

    assert.deepEqual(events.values, [
        {data, metadata: {user_id: "alice"}},
        {data: false, metadata: {}}
    ]);
    assert.deepEqual(payloads.values, [data, false]);

    payloads.subscription.unsubscribe();
    t.mock.timers.runAll();
    assert.strictEqual(channels.get("presence-room1.chat"), channel);
    channel.emit("client-typing", true, {user_id: "bob"});
    assert.deepEqual(events.values.at(-1), {data: true, metadata: {user_id: "bob"}});
    assert.deepEqual(payloads.values, [data, false]);

    events.subscription.unsubscribe();
    t.mock.timers.runAll();
    assert.equal(channels.has("presence-room1.chat"), false);
});

test("a shared metadata stream delivers the sender after an earlier observer throws", t => {
    const {source, channels} = makeSource();
    const events$ = source.selectWithMetadata("presence-chat", "client-typing");
    const failure = new Error("Metadata listener failed");
    const report = t.mock.method(console, "error", () => {});
    const first = events$.subscribe({next: () => { throw failure; }});
    const second = observe(events$);
    t.after(() => {
        first.unsubscribe();
        second.subscription.unsubscribe();
    });

    channels.get("presence-chat").emit("client-typing", false, {user_id: 0});

    assert.deepEqual(second.values, [{data: false, metadata: {user_id: "0"}}]);
    assert.deepEqual(report.mock.calls.map(call => call.arguments), [
        ["Pusher receive selector threw", failure]
    ]);
});

test("dispatches raw data and creates only the delivered metadata pair per event", t => {
    const {source, channels} = makeSource();
    const events = observe(source.selectWithMetadata("private-room", "client-update"));
    const create = t.mock.method(source, "metadataEvent");
    const data = {value: 1};

    // This mock passes metadata directly to the driver, bypassing the SDK's numeric zero check.
    [undefined, {}, {user_id: 0}].forEach((metadata, index) => {
        channels.get("private-room").emit("client-update", data, metadata);
        assert.equal(create.mock.callCount(), index + 1);
        const {arguments: [payload, sender], result: event} = create.mock.calls[index];
        assert.strictEqual(payload, data);
        assert.strictEqual(sender, index === 2 ? "0" : undefined);
        assert.strictEqual(event, events.values[index]);
        assert.deepEqual(event.metadata, sender === undefined ? {} : {user_id: sender});
    });
    assert.equal(new Set(events.values).size, 3);
    assert.equal(new Set(events.values.map(event => event.metadata)).size, 3);
});

[
    ["changing the sender ID", event => { event.metadata.user_id = "local-id"; }],
    ["replacing metadata", event => { event.metadata = {user_id: "local-id"}; }]
].forEach(([mutation, mutate]) => {
    test(`isolates presence sender metadata when a selector is ${mutation}`, () => {
        const {source, channels} = makeSource();
        const first$ = source.selectWithMetadata("presence-chat", "client-typing");
        const second$ = source.selectWithMetadata("presence-chat", "client-typing");
        const first = observe(first$.map(event => {
            mutate(event);
            return event;
        }));
        const second = observe(second$);
        const data = {typing: true};

        channels.get("presence-chat").emit("client-typing", data, {user_id: "alice"});

        assert.deepEqual(first.values, [{data, metadata: {user_id: "local-id"}}]);
        assert.deepEqual(second.values, [{data, metadata: {user_id: "alice"}}]);
        assert.strictEqual(second.values[0].data, data);
    });
});

test("shares the metadata binding until the last listener leaves and rebinds on restart", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const {source, channels} = makeSource();
    const first$ = source.selectWithMetadata("public-room", "update");
    const second$ = source.selectWithMetadata("public-room", "update");
    assert.equal(channels.has("public-room"), false);

    const first = observe(first$);
    const channel = channels.get("public-room");
    const callback = channel.callbacks.get("update");
    const second = observe(second$);
    const another = observe(second$);
    channel.emit("update", "first");

    first.subscription.unsubscribe();
    second.subscription.unsubscribe();
    t.mock.timers.runAll();
    assert.strictEqual(channel.callbacks.get("update"), callback);
    channel.emit("update", "second");
    another.subscription.unsubscribe();
    t.mock.timers.runAll();
    assert.equal(channel.callbacks.size, 0);

    assert.equal(channels.has("public-room"), false);
    const restarted = observe(first$);
    channels.get("public-room").emit("update", "restarted");
    assert.deepEqual(first.values, [{data: "first", metadata: {}}]);
    assert.deepEqual(second.values, first.values);
    assert.deepEqual(another.values, [...first.values, {data: "second", metadata: {}}]);
    assert.deepEqual(restarted.values, [{data: "restarted", metadata: {}}]);
});
