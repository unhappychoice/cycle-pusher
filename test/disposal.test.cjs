const assert = require("node:assert/strict");
const {EventEmitter} = require("node:events");
const {test} = require("node:test");
const {setImmediate, setTimeout} = require("node:timers/promises");
const {run} = require("@cycle/run");
const Stream = require("xstream").default;

class FakeChannel {
    constructor(name) {
        this.name = name;
    }

    subscribed = false;
    handlers = new Set();
    eventHandlers = new Map();
    triggered = [];

    bind_global(handler) {
        this.handlers.add(handler);
    }

    unbind_global(handler) {
        this.handlers.delete(handler);
    }

    bind(eventName, handler) {
        if (!this.eventHandlers.has(eventName)) this.eventHandlers.set(eventName, new Set());
        this.eventHandlers.get(eventName).add(handler);
    }

    unbind(eventName, handler) {
        this.eventHandlers.get(eventName).delete(handler);
    }

    emit(eventName, data, metadata) {
        this.handlers.forEach(handler => handler(eventName, data));
        this.eventHandlers.get(eventName)?.forEach(handler => handler(data, metadata));
    }

    trigger(eventName, data) {
        this.triggered.push([eventName, data]);
    }
}

class FakePusher {
    config = {};
    static instances = [];
    static isReady = true;
    connectionEvents = new EventEmitter();
    connection = {
        state: "connected",
        connection: {bind() {}, unbind() {}, close() {}},
        bind: this.connectionEvents.on.bind(this.connectionEvents),
        unbind: this.connectionEvents.off.bind(this.connectionEvents),
    };
    channelMap = new Map();
    channels = {
        add: name => this.addChannel(name),
        remove: name => this.channelMap.delete(name),
    };
    disconnectCount = 0;

    constructor() {
        FakePusher.instances.push(this);
        const network = FakePusher.Runtime.getNetwork();
        network.bind("online", () => {}, this);
        network.bind("offline", () => {}, this);
    }

    subscribe(name) {
        const channel = this.addChannel(name);
        channel.subscribed = !name.startsWith("presence-");
        return channel;
    }

    addChannel(name) {
        if (!this.channelMap.has(name)) this.channelMap.set(name, new FakeChannel(name));
        return this.channel(name);
    }

    allChannels() {
        return [...this.channelMap.values()];
    }

    channel(name) {
        return this.channelMap.get(name);
    }

    disconnect() {
        this.disconnectCount++;
        this.connection.state = "disconnected";
        this.connectionEvents.emit("disconnected");
    }
}

const pusherModule = require.resolve("pusher-js");
const realPusher = require(pusherModule);
FakePusher.Runtime = realPusher.Runtime;
require.cache[pusherModule].exports = FakePusher;
const {makePusherDriver} = require("../dist");
require.cache[pusherModule].exports = realPusher;

const payload = {channelName: "private-room", eventName: "client-message", data: "outbound"};

test("connection transitions reach later observers when an earlier observer throws", t => {
    const source = makePusherDriver("test-key", {cluster: "test"})(Stream.never());
    t.after(() => source.dispose());
    const {connectionEvents} = FakePusher.instances.at(-1);
    const states = [];
    const state$ = source.connectionState();
    t.mock.method(console, "error", () => {});
    const fail = t.mock.fn(() => { throw new Error("State observer failed"); });
    assert.doesNotThrow(() => state$.addListener({next: fail}));
    state$.addListener({next: state => states.push(state)});
    assert.deepEqual(states, ["connected"]);

    for (const current of ["connecting", "unavailable", "disconnected"]) {
        assert.doesNotThrow(() => {
            connectionEvents.emit("state_change", {current});
            connectionEvents.emit(current);
        });
    }
    assert.deepEqual(states, ["connected", "connecting", "unavailable", "disconnected"]);
    assert.deepEqual(fail.mock.calls.map(call => call.arguments[0]), states);

    const replay = t.mock.fn(() => { throw new Error("Replay observer failed"); });
    assert.doesNotThrow(() => state$.addListener({next: replay}));
    assert.deepEqual(replay.mock.calls.map(call => call.arguments), [["disconnected"]]);
});

test("channel resets reach later observers when an earlier observer throws", t => {
    const source = makePusherDriver("test-key", {cluster: "test"})(Stream.never());
    t.after(() => source.dispose());
    const {connectionEvents} = FakePusher.instances.at(-1);
    const resets$ = source.selectChannelResets();
    const next = t.mock.fn();
    resets$.addListener({next: () => { throw new Error("Reset observer failed"); }});
    resets$.addListener({next});

    assert.doesNotThrow(() => connectionEvents.emit("connecting"));
    assert.doesNotThrow(() => connectionEvents.emit("disconnected"));
    assert.deepEqual(next.mock.calls.map(call => call.arguments), [[undefined], [undefined]]);
});

test("disposing during a connection transition stops delivery after completion", t => {
    const source = makePusherDriver("test-key", {cluster: "test"})(Stream.never());
    t.after(() => source.dispose());
    const state$ = source.connectionState();
    const events = [];
    state$.addListener({next: state => {
        if (state === "connecting") source.dispose();
    }});
    state$.addListener({next: state => events.push(state), complete: () => events.push("complete")});

    FakePusher.instances.at(-1).connectionEvents.emit("connecting");
    assert.deepEqual(events, ["connected", "complete"]);
});

test("disposing during a channel reset stops delivery after completion", t => {
    const source = makePusherDriver("test-key", {cluster: "test"})(Stream.never());
    t.after(() => source.dispose());
    const resets$ = source.selectChannelResets();
    const events = [];
    resets$.addListener({next: () => source.dispose()});
    resets$.addListener({next: () => events.push("reset"), complete: () => events.push("complete")});

    FakePusher.instances.at(-1).connectionEvents.emit("connecting");
    assert.deepEqual(events, ["complete"]);
});

test("throwing debug listeners do not interrupt connection state or channel reset delivery", t => {
    const source = makePusherDriver("test-key", {cluster: "test"})(Stream.never());
    t.after(() => source.dispose());
    const {connectionEvents} = FakePusher.instances.at(-1);
    t.mock.method(console, "error", () => {});
    const debugState = t.mock.fn(() => { throw new Error("State debug listener failed"); });
    const debugReset = t.mock.fn(() => { throw new Error("Reset debug listener failed"); });
    const states = [];
    const reset = t.mock.fn();
    source.connectionState().setDebugListener({next: debugState});
    source.selectChannelResets().setDebugListener({next: debugReset});
    source.connectionState().addListener({next: state => states.push(state)});
    source.selectChannelResets().addListener({next: reset});

    connectionEvents.emit("state_change", {current: "connecting"});
    connectionEvents.emit("connecting");

    assert.deepEqual(states, ["connected", "connecting"]);
    assert.deepEqual(debugState.mock.calls.map(call => call.arguments[0]), states);
    assert.equal(debugReset.mock.callCount(), 1);
    assert.equal(reset.mock.callCount(), 1);
});

test("channel reset selectors notify current listeners when subscriptions reset", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const source = makePusherDriver("test-key", {cluster: "test"})(Stream.never());
    t.after(() => source.dispose());
    const {connectionEvents} = FakePusher.instances.at(-1);
    const isolated = source.isolateSource(source, "room1");
    const first = t.mock.fn();
    const second = t.mock.fn();
    const subscription = source.selectChannelResets().subscribe({next: first});

    assert.equal(first.mock.callCount(), 0);
    connectionEvents.emit("connecting");
    assert.deepEqual(first.mock.calls.map(call => call.arguments), [[undefined]]);

    isolated.selectChannelResets().addListener({next: second});
    assert.equal(second.mock.callCount(), 0);
    connectionEvents.emit("connected");
    assert.equal(first.mock.callCount(), 1);
    assert.equal(second.mock.callCount(), 0);

    subscription.unsubscribe();
    connectionEvents.emit("disconnected");
    assert.equal(first.mock.callCount(), 1);
    assert.deepEqual(second.mock.calls.map(call => call.arguments), [[undefined]]);
});

test("source disposal stops channel resets after a same-turn unsubscribe", t => {
    const source = makePusherDriver("test-key", {cluster: "test"})(Stream.never());
    t.after(() => source.dispose());
    const {connectionEvents} = FakePusher.instances.at(-1);
    const events = ["connecting", "disconnected"];
    const initialCounts = events.map(event => connectionEvents.listenerCount(event));
    const resets$ = source.selectChannelResets();
    const subscription = resets$.subscribe({});
    assert.deepEqual(events.map(event => connectionEvents.listenerCount(event)), initialCounts);

    subscription.unsubscribe();
    source.dispose();

    assert.deepEqual(events.map(event => connectionEvents.listenerCount(event)), [0, 0]);
    const complete = t.mock.fn();
    resets$.addListener({complete});
    assert.equal(complete.mock.callCount(), 1);
});

for (const [name, select] of [
    ["connectionState", source => source.connectionState()],
    ["selectChannelResets", source => source.selectChannelResets()],
    ["selectSubscriptionState", source => source.selectSubscriptionState("room")],
    ["select", source => source.select("room", "message")],
    ["selectWithMetadata", source => source.selectWithMetadata("room", "message")],
    ["presence selectWithMetadata", source => source.selectWithMetadata("presence-room", "pusher:subscription_succeeded")],
    ["subscription error selectWithMetadata", source => source.selectWithMetadata("private-room", "pusher:subscription_error")],
    ["encrypted selectWithMetadata", source => source.selectWithMetadata("private-encrypted-room", "message")],
    ["presence snapshot", source => source.select("presence-room", "pusher:subscription_succeeded")],
    ["selectMemberAdded", source => source.selectMemberAdded("presence-room")],
    ["selectMemberRemoved", source => source.selectMemberRemoved("presence-room")],
    ["scoped selectSendErrors", source => source.isolateSource(source, "scope").selectSendErrors("private-room")],
    ["selectMembers", source => source.selectMembers("presence-room")],
    ["selectSendErrors", source => source.selectSendErrors("private-room")],
]) {
    test(`disposal completes ${name} after a same-turn unsubscribe`, t => {
        const source = makePusherDriver("test-key", {cluster: "test"})(Stream.never());
        const socket = FakePusher.instances.at(-1);
        const sdkCalls = [
            t.mock.method(socket, "subscribe"),
            t.mock.method(socket.channels, "add"),
            t.mock.method(socket.connection, "bind"),
            t.mock.method(FakeChannel.prototype, "bind"),
            t.mock.method(FakeChannel.prototype, "bind_global"),
        ];
        const callCounts = () => sdkCalls.map(method => method.mock.callCount());
        const stream = select(source);
        stream.subscribe({}).unsubscribe();
        const initialCounts = callCounts();
        source.dispose();

        const next = t.mock.fn();
        const complete = t.mock.fn();
        stream.subscribe({next, complete});
        assert.equal(next.mock.callCount(), 0);
        assert.equal(complete.mock.callCount(), 1);
        assert.deepEqual(callCounts(), initialCounts);
    });

    test(`disposal completes later ${name} listeners when the first throws`, t => {
        const source = makePusherDriver("test-key", {cluster: "test"})(Stream.never());
        const stream = select(source);
        const error = new Error("Completion failed");
        const complete = t.mock.fn();
        stream.addListener({complete: () => { throw error; }});
        stream.addListener({complete});

        assert.throws(() => source.dispose(), cause => cause === error);
        assert.doesNotThrow(() => source.dispose());
        assert.equal(complete.mock.callCount(), 1);
    });
}

test("source disposal completes connection state and removes its binding immediately", () => {
    for (const unsubscribeFirst of [false, true]) {
        const source = makePusherDriver("test-key", {cluster: "test"})(Stream.never());
        const socket = FakePusher.instances.at(-1);
        const state$ = source.connectionState();
        const states = [];
        let completions = 0;
        const listener = {next: state => states.push(state), complete: () => completions++};
        const subscription = state$.subscribe(listener);
        assert.equal(socket.connectionEvents.listenerCount("state_change"), 1);

        if (unsubscribeFirst) subscription.unsubscribe();
        source.dispose();
        assert.equal(socket.connectionEvents.listenerCount("state_change"), 0);

        state$.addListener(listener);
        assert.deepEqual(states, ["connected"]);
        assert.equal(completions, unsubscribeFirst ? 1 : 2);
        assert.equal(socket.connectionEvents.listenerCount("state_change"), 0);
    }
});

test("a synchronous sink startup failure disposes only the new client", async t => {
    const driver = makePusherDriver("test-key", {cluster: "test"});
    const existing = driver(Stream.never());
    t.after(() => existing.dispose());
    const clients = [...FakePusher.instances];
    const network = FakePusher.Runtime.getNetwork();
    const bindings = () => ["online", "offline"].map(event => [...network.callbacks.get(event)]);
    const initialBindings = bindings();
    const error = new Error("Startup failed");
    let failed;
    const sink = Stream.create({
        start() {
            failed = FakePusher.instances.at(-1);
            throw error;
        },
        stop() {},
    });

    assert.throws(() => driver(sink), thrown => thrown === error);
    assert.equal(failed.connection.state, "disconnected");
    assert.deepEqual(bindings(), initialBindings);
    await Promise.resolve();
    assert.deepEqual(FakePusher.instances, clients);
    assert.equal(clients.at(-1).disconnectCount, 0);
});

test("starting a batch of clients reads a linear number of network callbacks", t => {
    const {callbacks} = FakePusher.Runtime.getNetwork();
    const get = callbacks.get.bind(callbacks);
    let reads = 0;
    t.mock.method(callbacks, "get", event => new Proxy(get(event) ?? [], {
        get(target, key) {
            if (typeof key === "string" && /^\d+$/.test(key)) reads++;
            return target[key];
        },
    }));
    const driver = makePusherDriver("test-key", {cluster: "test"});
    const sources = [];
    t.after(() => sources.forEach(source => source.dispose()));

    for (const size of [100, 200, 400]) {
        while (sources.length < size) sources.push(driver(Stream.never()));
        assert.ok(reads <= 6 * size, `${reads} callback reads for ${size} clients`);
    }
});

test("disposing another client during construction preserves active and external listeners", t => {
    const network = FakePusher.Runtime.getNetwork();
    const events = ["online", "offline"];
    const bindings = () => events.map(event => [...(network.callbacks.get(event) ?? [])]);
    const external = () => {};
    events.forEach(event => network.bind(event, external));
    t.after(() => events.forEach(event => network.unbind(event, external)));
    const driver = makePusherDriver("test-key", {cluster: "test"});
    const active = driver(Stream.never());
    t.after(() => active.dispose());
    const expected = bindings();
    const previous = driver(Stream.never());
    const bind = network.bind.bind(network);
    t.mock.method(network, "bind", (...args) => {
        bind(...args);
        if (args[0] === "online") previous.dispose();
    });

    const next = driver(Stream.never());
    next.dispose();
    assert.deepEqual(bindings(), expected);
});

test("disposing an outer driver preserves the nested driver's network listeners", t => {
    const network = FakePusher.Runtime.getNetwork();
    const createSource = () => makePusherDriver("test-key", {cluster: "test"})(Stream.never());
    const bind = network.bind.bind(network);
    let outerSocket;
    let innerSource;
    t.mock.method(network, "bind", (event, listener, socket) => {
        bind(event, listener, socket);
        if (outerSocket) return;
        outerSocket = socket;
        innerSource = createSource();
    });

    const outerSource = createSource();
    const innerSocket = FakePusher.instances.at(-1);
    t.after(() => {
        outerSource.dispose();
        innerSource.dispose();
    });
    const bindingsFor = socket => ["online", "offline"].map(event =>
        network.callbacks.get(event)?.filter(({context}) => context === socket).length ?? 0
    );

    assert.notEqual(outerSocket, innerSocket);
    assert.deepEqual(bindingsFor(outerSocket), [1, 1]);
    assert.deepEqual(bindingsFor(innerSocket), [1, 1]);
    outerSource.dispose();
    assert.deepEqual(bindingsFor(outerSocket), [0, 0]);
    assert.deepEqual(bindingsFor(innerSocket), [1, 1]);
    innerSource.dispose();
    assert.deepEqual(bindingsFor(innerSocket), [0, 0]);
});

test("source disposal finishes cleanup and completes other streams when a listener throws", async t => {
    const network = FakePusher.Runtime.getNetwork();
    const networkCounts = () => ["online", "offline"].map(event => network.callbacks.get(event)?.length ?? 0);
    const baseline = networkCounts();
    const source = makePusherDriver("test-key", {cluster: "test"})(Stream.never());
    const socket = FakePusher.instances.at(-1);
    const error = new Error("Reset completion failed");
    const stateComplete = t.mock.fn();
    const rosterComplete = t.mock.fn();
    const receiveComplete = t.mock.fn();
    const sendErrorComplete = t.mock.fn();
    const reset = t.mock.fn();
    source.selectChannelResets().addListener({next: reset, complete: () => { throw error; }});
    source.connectionState().addListener({complete: stateComplete});
    source.selectMembers("presence-room").addListener({complete: rosterComplete});
    source.select(payload.channelName, "message").addListener({
        complete: () => { throw new Error("Receive completion failed"); },
    });
    source.select(payload.channelName, "other").addListener({complete: receiveComplete});
    source.selectSendErrors(payload.channelName).addListener({
        complete: () => { throw new Error("Send error completion failed"); },
    });
    source.selectSendErrors(payload.channelName).addListener({complete: sendErrorComplete});
    assert.deepEqual(networkCounts(), baseline.map(count => count + 1));

    const channel = socket.channel(payload.channelName);
    assert.throws(() => source.dispose(), cause => cause === error);
    assert.doesNotThrow(() => source.dispose());
    assert.equal(socket.disconnectCount, 1);
    assert.deepEqual(socket.connectionEvents.eventNames(), []);
    assert.equal(channel.handlers.size, 0);
    assert.deepEqual(networkCounts(), baseline);
    assert.equal(reset.mock.callCount(), 0);
    assert.equal(stateComplete.mock.callCount(), 1);
    assert.equal(rosterComplete.mock.callCount(), 1);
    assert.equal(receiveComplete.mock.callCount(), 1);
    assert.equal(sendErrorComplete.mock.callCount(), 1);
    await Promise.resolve();
    assert.equal(FakePusher.instances.includes(socket), false);
});

for (const order of ["registration", "reverse registration"]) {
    for (const size of [32, 64, 128]) {
        test(`Disposing clients in ${order} order scans ${size} instances once`, async t => {
            const driver = makePusherDriver("test-key", {cluster: "test"});
            const instances = FakePusher.instances;
            const clients = Array.from({length: size}, () => {
                const source = driver(Stream.never());
                return {source, socket: instances.at(-1)};
            });
            const active = clients.filter((_, index) => index % 8 === 0);
            const disposed = clients.filter((_, index) => index % 8 !== 0);
            if (order !== "registration") disposed.reverse();

            t.after(() => {
                FakePusher.instances = instances;
                active.forEach(({source}) => source.dispose());
            });
            let reads = 0;
            const registry = new Proxy(instances, {
                get(target, key, receiver) {
                    if (typeof key === "string" && /^\d+$/.test(key)) reads++;
                    return Reflect.get(target, key, receiver);
                },
            });
            FakePusher.instances = registry;
            disposed.forEach(({source}) => source.dispose());
            assert.equal(instances.length, size);
            disposed.forEach(({socket}) => assert.equal(socket.disconnectCount, 1));

            await Promise.resolve();
            assert.ok(reads <= size, `${reads} reads for ${size} clients`);
            assert.equal(FakePusher.instances, registry);
            assert.equal(instances.length, active.length);
            active.forEach(({socket}, index) => assert.equal(instances[index], socket));
            disposed.forEach(({socket}) => assert.equal(socket.disconnectCount, 2));
        });
    }
}

test("Cycle run disposes each Pusher client and its channel handlers", async () => {
    const makeMain = received => ({pusher}) => {
        pusher.select(payload.channelName, "message").addListener({next: data => received.push(data)});
        pusher.select(payload.channelName, "other");
        pusher.select("second-room", "message");
        return {pusher: Stream.of(payload)};
    };

    const driver = makePusherDriver("test-key", {cluster: "test"});
    for (const runNumber of [1, 2]) {
        const received = [];
        const dispose = run(makeMain(received), {pusher: driver});
        await setImmediate();
        assert.equal(FakePusher.instances.length, 1, `run ${runNumber}`);
        const socket = FakePusher.instances.at(-1);
        const room = socket.channel(payload.channelName);
        assert.deepEqual(room.triggered, [["client-message", "outbound"]]);
        assert.equal(room.handlers.size, 1);
        room.emit("message", "before disposal");
        assert.deepEqual(received, ["before disposal"]);

        dispose();
        assert.equal(socket.disconnectCount, 1);
        assert.equal(room.handlers.size, 0);
        assert.deepEqual(socket.allChannels(), []);
        room.emit("message", "after disposal");
        assert.deepEqual(received, ["before disposal"]);
        await Promise.resolve();
        assert.deepEqual(FakePusher.instances, []);
    }
});

test("source disposal unsubscribes from the sink and is idempotent", async () => {
    let stopCount = 0;
    const sink = Stream.create({start() {}, stop() { stopCount++; }});
    const source = makePusherDriver("test-key", {cluster: "test"})(sink);
    const socket = FakePusher.instances.at(-1);
    const completed = [];
    const messages = source.select(payload.channelName, "message");
    messages.addListener({complete: () => completed.push("message")});
    source.select(payload.channelName, "other").addListener({complete: () => completed.push("other")});
    const delayed = source.select(payload.channelName, "delayed");
    const delayedMembers = source.selectMembers("presence-room");
    const resets = source.isolateSource(source, "room1").selectChannelResets();
    resets.addListener({complete: () => completed.push("resets")});
    const room = socket.channel(payload.channelName);
    const externalHandler = () => {};
    room.bind_global(externalHandler);
    sink.shamefullySendNext(payload);

    source.dispose();
    source.dispose();
    resets.addListener({complete: () => completed.push("late resets")});
    sink.shamefullySendNext(payload);
    delayed.addListener({complete: () => completed.push("delayed")});
    delayedMembers.addListener({
        next: () => assert.fail("Disposed selectors must not emit a roster"),
        complete: () => completed.push("delayed members"),
    });
    messages.addListener({complete: () => completed.push("restarted")});
    source.select("late-room", "message").addListener({complete: () => completed.push("late")});
    source.selectMembers("presence-late").addListener({});
    await setTimeout(0);

    assert.deepEqual(room.triggered, [["client-message", "outbound"]]);
    assert.deepEqual([...room.handlers], [externalHandler]);
    assert.equal(stopCount, 1);
    assert.equal(socket.disconnectCount, 2);
    assert.deepEqual(completed, [
        "resets", "message", "other", "late resets", "delayed", "delayed members", "restarted", "late"
    ]);
    assert.deepEqual(socket.connectionEvents.eventNames(), []);
    assert.equal(socket.channelMap.has("late-room"), false);
    assert.equal(socket.channelMap.has("presence-late"), false);
});

test("disposal during dispatch completes every active selector and stops delivery", async () => {
    const source = makePusherDriver("test-key", {cluster: "test"})(Stream.never());
    const socket = FakePusher.instances.at(-1);
    const completed = [];
    const received = [];
    source.select("presence-room", "message").addListener({
        next: () => source.dispose(),
        complete: () => completed.push("first"),
    });
    source.select("presence-room", "message").addListener({
        next: value => received.push(value),
        complete: () => completed.push("second"),
    });
    source.selectMembers("presence-room").addListener({
        next: value => received.push(value),
        complete: () => completed.push("members"),
    });
    source.selectMemberAdded("presence-room").addListener({
        complete: () => completed.push("member added"),
    });

    socket.channel("presence-room").emit("message", "in flight");

    assert.deepEqual(received, []);
    assert.deepEqual(completed.sort(), ["first", "member added", "members", "second"]);
    assert.deepEqual(socket.connectionEvents.eventNames(), []);
    assert.equal(socket.disconnectCount, 1);
    await Promise.resolve();
    assert.equal(FakePusher.instances.includes(socket), false);
});

function assertDisposalStopsDelivery(source, stream, emit) {
    const notifications = [];
    stream.addListener({
        next: () => {
            notifications.push("first next");
            source.dispose();
        },
        complete: () => notifications.push("first complete"),
    });
    stream.addListener({
        next: () => notifications.push("second next"),
        complete: () => notifications.push("second complete"),
    });

    emit();

    assert.deepEqual(notifications, ["first next", "first complete", "second complete"]);
}

for (const scope of ["root", "isolated"]) {
    test(`disposal stops delivery to later observers of a shared ${scope} send error stream`, () => {
        const sink = Stream.create();
        const source = makePusherDriver("test-key", {cluster: "test"})(sink);
        const selector = scope === "root" ? source : source.isolateSource(source, "team");
        const errors = selector.selectSendErrors(payload.channelName);
        const channelName = scope === "root" ? payload.channelName : "private-team.room";

        assertDisposalStopsDelivery(source, errors, () => sink.shamefullySendNext({...payload, channelName}));
    });
}

test("disposal stops delivery to later observers of a shared event stream", () => {
    const source = makePusherDriver("test-key", {cluster: "test"})(Stream.never());
    const socket = FakePusher.instances.at(-1);
    const messages = source.select("room", "message");

    assertDisposalStopsDelivery(source, messages, () => socket.channel("room").emit("message", "in flight"));
});

test("disposal stops delivery to later observers of a shared presence roster", () => {
    const source = makePusherDriver("test-key", {cluster: "test"})(Stream.never());
    const socket = FakePusher.instances.at(-1);
    const members = source.selectMembers("presence-room");

    assertDisposalStopsDelivery(source, members, () => {
        const room = socket.channel("presence-room");
        room.subscribed = true;
        room.members = {members: {alice: {}}};
        room.emit("pusher:subscription_succeeded", room.members);
    });
});

test("source disposal unbinds and completes metadata selectors", () => {
    const source = makePusherDriver("test-key", {cluster: "test"})(Stream.never());
    const socket = FakePusher.instances.at(-1);
    const received = [];
    const completed = [];
    const event = "client-message";
    const presence = source.selectWithMetadata("presence-room", event);
    const encrypted = source.selectWithMetadata("private-encrypted-room", event);
    const delayed = source.selectWithMetadata("presence-room", "delayed");
    const observe = name => ({
        next: value => received.push(value),
        complete: () => completed.push(name),
    });
    presence.addListener(observe("presence"));
    encrypted.addListener(observe("encrypted"));

    const presenceChannel = socket.channel("presence-room");
    const encryptedChannel = socket.channel("private-encrypted-room");
    const externalHandler = () => {};
    presenceChannel.bind(event, externalHandler);
    presenceChannel.emit(event, "before", {user_id: "sender"});
    encryptedChannel.emit(event, false);

    source.dispose();
    presenceChannel.emit(event, "after", {user_id: "sender"});
    encryptedChannel.emit(event, true);
    delayed.addListener(observe("delayed"));
    source.selectWithMetadata("late-room", event).addListener(observe("late"));

    assert.deepEqual(received, [
        {data: "before", metadata: {user_id: "sender"}},
        {data: false, metadata: {}},
    ]);
    assert.deepEqual(completed, ["presence", "encrypted", "delayed", "late"]);
    assert.deepEqual([...presenceChannel.eventHandlers.get(event)], [externalHandler]);
    assert.equal(encryptedChannel.handlers.size, 0);
    assert.equal(socket.channelMap.has("late-room"), false);
});

test("disposal drops queued sends and completes send error selectors", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const sink = Stream.create();
    const source = makePusherDriver("test-key", {cluster: "test"})(sink);
    const socket = FakePusher.instances.at(-1);
    source.select(payload.channelName, "message").addListener({});
    const room = socket.channel(payload.channelName);
    room.subscribed = false;
    const errors = source.selectSendErrors(payload.channelName);
    const completed = [];
    const failures = [];
    const observe = name => ({
        next: error => failures.push(error),
        complete: () => completed.push(name),
    });
    errors.addListener(observe("active"));

    sink.shamefullySendNext(payload);
    source.dispose();
    errors.addListener(observe("restarted"));
    source.selectSendErrors(payload.channelName).addListener(observe("late"));

    room.subscribed = true;
    room.emit("pusher:subscription_succeeded");
    socket.connectionEvents.emit("disconnected");
    t.mock.timers.tick(20_000);
    assert.deepEqual(room.triggered, []);
    assert.deepEqual(failures, []);
    assert.deepEqual(completed, ["active", "restarted", "late"]);
    assert.deepEqual(socket.connectionEvents.eventNames(), []);
});
