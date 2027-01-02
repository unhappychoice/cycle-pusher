const assert = require("node:assert/strict");
const {EventEmitter} = require("node:events");
const {test} = require("node:test");
const {setTimeout: delay} = require("node:timers/promises");
const Stream = require("xstream").default;
const attachMockTransport = require("./mock-transport.cjs");

const pusherModule = require.resolve("pusher-js");
require("pusher-js");

class FakePusher {
    static instances = [];
    config = {};

    constructor() {
        this.channels = new Map();
        this.channels.remove = name => this.channels.delete(name);
        this.channels.add = name => this.addChannel(name);
        this.connection = new EventEmitter();
        attachMockTransport(this.connection);
        this.connection.unbind = this.connection.off.bind(this.connection);
        this.connection.bind = this.connection.on.bind(this.connection);
        this.connection.state = "connecting";
        this.connection.on("connecting", () => {
            this.channels.forEach(channel => {
                channel.subscribed = false;
                channel.subscriptionPending = false;
            });
        });
        this.connection.on("connected", () => {
            this.channels.forEach(channel => { channel.subscriptionPending = true; });
        });
        FakePusher.instance = this;
    }

    allChannels() {
        return [...this.channels.values()];
    }

    channel(name) {
        return this.channels.get(name);
    }

    subscribe(name) {
        const channel = this.channels.add(name);
        if (!channel.subscribed) channel.subscriptionPending = this.connection.state === "connected";
        return channel;
    }

    addChannel(name) {
        if (this.channels.has(name)) return this.channels.get(name);
        const channel = {
            name,
            subscribed: false,
            subscriptionPending: false,
            sent: [],
            bind_global(callback) { this.emit = callback; },
            unbind_global() { delete this.emit; },
            bind() {},
            trigger(event, data) { this.sent.push([event, data]); return true; }
        };
        this.channels.set(name, channel);
        return channel;
    }

    disconnect() {}

    connect() {
        this.changeState("connected");
    }

    changeState(current) {
        const previous = this.connection.state;
        this.connection.state = current;
        this.connection.emit("state_change", {previous, current});
        this.connection.emit(current);
    }
}

const originalPusher = require.cache[pusherModule].exports;
require.cache[pusherModule].exports = FakePusher;
const {makePusherDriver} = require("../dist");
require.cache[pusherModule].exports = originalPusher;

const payload = {channelName: "private-room", eventName: "client-message", data: {id: 1}};

function setup(onSendFailure) {
    const sink = Stream.create();
    const source = makePusherDriver("key", {}, onSendFailure)(sink);
    const socket = FakePusher.instance;
    source.select(payload.channelName, "message").addListener({});
    const errors = [];
    source.selectSendErrors(payload.channelName).addListener({next: error => errors.push(error)});
    return {sink, source, socket, channel: socket.channel(payload.channelName), errors};
}

function forward(input, sink) {
    input.addListener({
        next: value => sink.shamefullySendNext(value),
        complete: () => sink.shamefullySendComplete()
    });
}

function succeed(channel) {
    channel.subscribed = true;
    channel.subscriptionPending = false;
    channel.emit("pusher:subscription_succeeded");
}

const pendingCapacity = 1000;

test("sends sequential events on a ready channel without creating pending queues", t => {
    const {sink, source, socket, channel} = setup();
    socket.connect();
    succeed(channel);
    const enqueue = t.mock.method(source.pending, "enqueue");
    const events = Array.from({length: 10}, (_, id) => ({...payload, data: {id}}));

    events.forEach(event => sink.shamefullySendNext(event));

    assert.deepEqual(channel.sent, events.map(event => [event.eventName, event.data]));
    assert.equal(enqueue.mock.callCount(), 0);
});

[1, 2].forEach(channelCount => {
    test(`bounds a stalled send burst across ${channelCount} registered channel(s)`, t => {
        t.mock.timers.enable({apis: ["setTimeout"]});
        const {sink, source, socket, errors} = setup();
        const channelNames = [payload.channelName, "private-other"].slice(0, channelCount);
        const errorsByChannel = [errors, []];
        channelNames.slice(1).forEach(name => {
            source.select(name, "message").addListener({});
            source.selectSendErrors(name).addListener({next: error => errorsByChannel[1].push(error)});
        });

        const events = Array.from({length: pendingCapacity + 4}, (_, id) => ({
            ...payload, channelName: channelNames[id % channelCount], data: {id}
        }));
        events.forEach((event, index) => {
            if (index === pendingCapacity + 2) socket.connect();
            sink.shamefullySendNext(event);
        });

        channelNames.forEach((name, index) => {
            const channel = socket.channel(name);
            const overflow = events.slice(pendingCapacity).filter(event => event.channelName === name);
            assert.deepEqual(errorsByChannel[index], overflow.map(payload => ({payload, reason: "queue-overflow"})));
            assert.deepEqual(channel.sent, []);
            succeed(channel);
            const accepted = events.slice(0, pendingCapacity).filter(event => event.channelName === name);
            const next = {...payload, channelName: name, data: {id: events.length}};
            sink.shamefullySendNext(next);
            t.mock.timers.tick(0);
            assert.deepEqual(channel.sent, [...accepted, next].map(event => [event.eventName, event.data]));
        });
    });
});

test("reclaims each slot before triggering and keeps the rest of a partial drain counted", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const {sink, socket, channel, errors} = setup();
    const backlog = Array.from({length: pendingCapacity}, (_, data) => ({...payload, data}));
    const replacements = backlog.slice(0, 100).map(event => ({...event, data: event.data + pendingCapacity}));
    socket.connect();
    backlog.forEach(event => sink.shamefullySendNext(event));
    const trigger = channel.trigger.bind(channel);
    channel.trigger = (event, data) => {
        if (data === 0) sink.shamefullySendNext(replacements[0]);
        return trigger(event, data);
    };

    succeed(channel);
    assert.equal(channel.sent.length, 100);
    replacements.slice(1).forEach(event => sink.shamefullySendNext(event));
    sink.shamefullySendNext(payload);
    assert.deepEqual(errors, [{payload, reason: "queue-overflow"}]);
    t.mock.timers.runAll();
    assert.deepEqual(channel.sent, [...backlog, ...replacements].map(event => [event.eventName, event.data]));
});

["subscription-error", "connection-unavailable"].forEach(reason => {
    const cause = reason === "subscription-error" ? {status: 403} : "unavailable";
    const backlog = Array.from({length: pendingCapacity}, (_, data) => ({...payload, data}));
    const failChannel = (socket, channel) => {
        if (reason === "subscription-error") {
            channel.subscriptionPending = false;
            channel.emit("pusher:subscription_error", cause);
        } else {
            socket.changeState(cause);
        }
    };
    const fail = ({socket, channel, sink}) => {
        socket.connect();
        backlog.forEach(event => sink.shamefullySendNext(event));
        failChannel(socket, channel);
    };

    test(`reuses only the slots freed by ${reason} inside the first failure observer`, t => {
        t.mock.timers.enable({apis: ["setTimeout"]});
        const {sink, source, socket, channel, errors} = setup();
        const other = {...payload, channelName: "private-other"};
        const otherErrors = [];
        source.select(other.channelName, "message").addListener({});
        source.selectSendErrors(other.channelName).addListener({next: error => otherErrors.push(error)});
        socket.connect();
        sink.shamefullySendNext(payload);
        const otherBacklog = Array.from({length: pendingCapacity - 1}, (_, data) => ({...other, data}));
        otherBacklog.forEach(event => sink.shamefullySendNext(event));

        const disconnected = reason === "connection-unavailable";
        const replacements = Array.from({length: disconnected ? pendingCapacity : 1}, (_, data) => ({
            ...other, data: pendingCapacity + data
        }));
        source.selectSendErrors(payload.channelName).addListener({
            next: () => {
                if (disconnected) socket.changeState("connecting");
                replacements.forEach(event => sink.shamefullySendNext(event));
                sink.shamefullySendNext(other);
            }
        });
        failChannel(socket, channel);
        if (disconnected) socket.connect();

        const receiver = socket.channel(other.channelName);
        succeed(receiver);
        t.mock.timers.runAll();
        const expected = disconnected ? replacements : [...otherBacklog, ...replacements];
        assert.deepEqual(receiver.sent, expected.map(event => [event.eventName, event.data]));
        assert.deepEqual(errors, [{payload, reason, cause}]);
        const failed = disconnected ? otherBacklog.map(payload => ({payload, reason, cause})) : [];
        assert.deepEqual(otherErrors, [...failed, {payload: other, reason: "queue-overflow"}]);
    });

    test(`batches queued failures and immediately reclaims capacity after ${reason}`, t => {
        t.mock.timers.enable({apis: ["setTimeout"]});
        const context = setup();
        const {sink, socket, channel, errors, source} = context;
        const boundaries = [];
        source.selectSendErrors(payload.channelName).addListener({
            next: () => {
                if (errors.length % 100 === 0) setTimeout(() => boundaries.push(errors.length), 0);
            }
        });
        fail(context);
        assert.equal(errors.length, 100);

        socket.changeState("connecting");
        backlog.forEach(event => sink.shamefullySendNext(event));
        assert.equal(errors.length, 100);
        socket.connect();
        succeed(channel);
        t.mock.timers.runAll();
        assert.deepEqual(boundaries, [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000]);
        assert.deepEqual(errors, backlog.map(payload => ({payload, reason, cause})));
        assert.deepEqual(channel.sent, backlog.map(event => [event.eventName, event.data]));
    });

    test(`a listener joining between batches receives only pending ${reason} notifications`, t => {
        t.mock.timers.enable({apis: ["setTimeout"]});
        const sink = Stream.create();
        const source = makePusherDriver("key", {})(sink);
        const socket = FakePusher.instance;
        source.select(payload.channelName, "message").addListener({});
        socket.connect();
        const events = backlog.slice(0, 101);
        events.forEach(event => sink.shamefullySendNext(event));
        failChannel(socket, socket.channel(payload.channelName));

        const errors = [];
        source.selectSendErrors(payload.channelName).addListener({next: error => errors.push(error)});
        assert.deepEqual(errors, []);
        t.mock.timers.runAll();
        assert.deepEqual(errors, [{payload: events[100], reason, cause}]);
        source.dispose();
    });

    test(`bounds repeated queued failures before timers run after ${reason}`, t => {
        t.mock.timers.enable({apis: ["setTimeout"]});
        const context = setup();
        const {socket, errors, source} = context;
        for (let attempt = 0; attempt < 4; attempt++) {
            socket.changeState("connecting");
            fail(context);
            assert.equal(errors.length, 100);
        }

        t.mock.timers.runAll();
        const retained = [...backlog, ...backlog.slice(0, 100)];
        assert.equal(errors.length, retained.length);
        assert.deepEqual(errors, retained.map(payload => ({payload, reason, cause})));
        source.dispose();
    });

    test(`disposal releases queued notifications after ${reason}`, t => {
        t.mock.timers.enable({apis: ["setTimeout"]});
        const context = setup();
        const {source, errors} = context;
        fail(context);
        context.socket.changeState("connecting");
        fail(context);
        assert.equal(source.failures.queue.length, 1000);
        const timer = source.failures.timer;
        assert.notEqual(timer, undefined);
        const cancel = t.mock.method(globalThis, "clearTimeout");
        source.dispose();
        assert.ok(cancel.mock.calls.some(({arguments: [handle]}) => handle === timer));
        assert.equal(source.failures.queue.length, 0);
        t.mock.timers.runAll();
        assert.equal(errors.length, 100);
    });
});

test("shares deferred capacity and FIFO order with failures raised by a listener", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const {sink, source, socket, errors} = setup();
    const nested = {...payload, data: "nested"};
    source.selectSendErrors(payload.channelName).addListener({
        next: error => {
            if (error.payload.data === 0) sink.shamefullySendNext(nested);
        }
    });

    const send = data => sink.shamefullySendNext({...payload, data});
    const first = Array.from({length: pendingCapacity}, (_, id) => id);
    first.forEach(send);
    socket.changeState("unavailable");
    socket.changeState("connecting");
    first.forEach(id => send(id + pendingCapacity));
    socket.changeState("unavailable");
    assert.equal(errors.length, 100);
    assert.equal(source.failures.queue.length, 1000);

    t.mock.timers.runAll();
    assert.deepEqual(errors.map(error => error.payload.data), [
        ...first, nested.data, ...first.slice(0, 99).map(id => id + pendingCapacity)
    ]);
    source.dispose();
});

test("shares the same turn's budget across consecutive subscription failures", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const {sink, source, socket, channel, errors} = setup();
    const other = {...payload, channelName: "private-other"};
    source.select(other.channelName, "message").addListener({});
    source.selectSendErrors(other.channelName).addListener({next: error => errors.push(error)});
    socket.connect();
    const events = Array.from({length: 150}, (_, data) => ({...(data < 75 ? payload : other), data}));
    events.forEach(event => sink.shamefullySendNext(event));
    const expected = events.map(payload => ({
        payload, reason: "subscription-error", cause: {status: payload.data < 75 ? 403 : 500}
    }));

    channel.emit("pusher:subscription_error", {status: 403});
    assert.equal(errors.length, 75);
    socket.channel(other.channelName).emit("pusher:subscription_error", {status: 500});
    assert.deepEqual(errors, expected.slice(0, 100));
    t.mock.timers.runAll();
    assert.deepEqual(errors, expected);
});

test("shares a failure batch across channels and preserves overlapping failure causes", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const {sink, source, socket, errors} = setup();
    const other = {...payload, channelName: "private-other"};
    source.select(other.channelName, "message").addListener({});
    source.selectSendErrors(other.channelName).addListener({next: error => errors.push(error)});
    const events = Array.from({length: 150}, (_, data) => ({...(data < 75 ? payload : other), data}));
    events.forEach(event => sink.shamefullySendNext(event));
    socket.changeState("unavailable");
    assert.equal(errors.length, 100);

    socket.changeState("connecting");
    sink.shamefullySendNext(other);
    socket.connect();
    const cause = {status: 403};
    socket.channel(other.channelName).emit("pusher:subscription_error", cause);
    assert.equal(errors.length, 100);
    t.mock.timers.runAll();
    assert.deepEqual(errors, [
        ...events.map(payload => ({payload, reason: "connection-unavailable", cause: "unavailable"})),
        {payload: other, reason: "subscription-error", cause}
    ]);
});

test("sends a copied child payload to the nested source channel", () => {
    const sink = Stream.create();
    const source = makePusherDriver("key", {})(sink);
    const team = source.isolateSource(source, "team");
    const chat = team.isolateSource(team, "chat");
    const outgoing = {...payload, channelName: "private-cache-room"};
    chat.select(outgoing.channelName, "message").addListener({});

    const socket = FakePusher.instance;
    const channel = socket.channel("private-cache-team.chat.room");
    socket.connect();
    succeed(channel);

    const data = {edited: true};
    const copied = team.isolateSink(Stream.of(outgoing), "chat").map(child => ({...child, data}));
    forward(source.isolateSink(copied, "team"), sink);
    assert.deepEqual(channel.sent, [[outgoing.eventName, data]]);
});

test("sends a completed one-shot sink after subscription succeeds", () => {
    const {sink, socket, channel, errors} = setup();
    forward(Stream.of(payload), sink);
    assert.deepEqual(channel.sent, []);
    socket.connect();
    assert.deepEqual(channel.sent, []);
    succeed(channel);
    succeed(channel);
    assert.deepEqual(channel.sent, [[payload.eventName, payload.data]]);
    assert.deepEqual(errors, []);
});

test("drains sends for a channel registered only through the metadata selector", () => {
    const sink = Stream.create();
    const source = makePusherDriver("key", {})(sink);
    const socket = FakePusher.instance;
    source.selectWithMetadata(payload.channelName, "message").addListener({});
    const channel = socket.channel(payload.channelName);

    sink.shamefullySendNext(payload);
    assert.deepEqual(channel.sent, []);
    socket.connect();
    succeed(channel);
    assert.deepEqual(channel.sent, [[payload.eventName, payload.data]]);
});

test("reads the root sink event name once and triggers with the validated value", () => {
    const {sink, socket, channel, errors} = setup();
    socket.connect();
    succeed(channel);
    let eventNameReads = 0;

    sink.shamefullySendNext({
        ...payload,
        get eventName() {
            return ++eventNameReads === 1 ? "client-first" : "message";
        }
    });

    assert.equal(eventNameReads, 1);
    assert.deepEqual(channel.sent, [["client-first", payload.data]]);
    assert.deepEqual(errors, []);
});

test("preserves queued payload fields when the input object is reused", () => {
    const {sink, socket, channel, errors} = setup();
    const input = {...payload};
    sink.shamefullySendNext(input);
    Object.assign(input, {channelName: "private-other", eventName: "invalid", data: {id: 2}});

    socket.connect();
    succeed(channel);
    assert.deepEqual(channel.sent, [[payload.eventName, payload.data]]);
    assert.deepEqual(errors, []);
});

test("queues sends from the connecting state change after a subscription failure", () => {
    const {sink, socket, channel, errors} = setup();
    socket.connect();
    channel.subscriptionPending = false;
    channel.emit("pusher:subscription_error");
    socket.connection.on("state_change", ({current}) => {
        if (current === "connecting") sink.shamefullySendNext(payload);
    });

    socket.changeState("connecting");
    socket.connect();
    succeed(channel);
    assert.deepEqual(channel.sent, [[payload.eventName, payload.data]]);
    assert.deepEqual(errors, []);
});

test("queues sends from state_change before connected starts subscriptions, including after reconnect", () => {
    const {sink, socket, channel, errors} = setup();
    socket.connection.on("state_change", ({current}) => {
        if (current !== "connected") return;
        assert.equal(channel.subscriptionPending, false);
        sink.shamefullySendNext(payload);
    });

    socket.connect();
    assert.deepEqual(channel.sent, []);
    const cause = {type: "AuthError", status: 403};
    channel.subscriptionPending = false;
    channel.emit("pusher:subscription_error", cause);
    assert.deepEqual(errors, [{payload, reason: "subscription-error", cause}]);

    socket.changeState("connecting");
    socket.connect();
    assert.deepEqual(channel.sent, []);
    succeed(channel);
    assert.deepEqual(channel.sent, [[payload.eventName, payload.data]]);
    assert.deepEqual(errors, [{payload, reason: "subscription-error", cause}]);
});

test("queues sends while reconnecting even before Pusher clears the old subscription", () => {
    const {sink, socket, channel, errors} = setup();
    socket.connect();
    succeed(channel);
    channel.trigger = (event, data) => {
        if (socket.connection.state !== "connected") return false;
        channel.sent.push([event, data]);
        return true;
    };
    socket.connection.on("state_change", ({current}) => {
        if (current !== "connecting") return;
        assert.equal(channel.subscribed, true);
        sink.shamefullySendNext(payload);
    });

    socket.changeState("connecting");
    socket.connect();
    assert.deepEqual(channel.sent, []);
    assert.deepEqual(errors, []);
    succeed(channel);
    assert.deepEqual(channel.sent, [[payload.eventName, payload.data]]);
    assert.deepEqual(errors, []);
});

test("reports each queued send on subscription error and clears the queue", () => {
    const {sink, source, channel, errors} = setup();
    const states = [];
    source.selectSubscriptionState(payload.channelName).addListener({next: state => states.push(state)});
    const statesAtSendError = [];
    source.selectSendErrors(payload.channelName).addListener({
        next: () => statesAtSendError.push(states.at(-1))
    });
    const second = {...payload, data: {id: 2}};
    forward(Stream.of(payload, second), sink);
    const cause = {type: "AuthError", status: 403};
    channel.emit("pusher:subscription_error", cause);
    assert.deepEqual(errors, [payload, second].map(payload => ({payload, reason: "subscription-error", cause})));
    assert.deepEqual(statesAtSendError, errors.map(() => ({status: "failed", cause})));
    succeed(channel);
    assert.deepEqual(channel.sent, []);
});

test("shares the subscription failure cause with later sends only for the same attempt", () => {
    const {sink, socket, channel, errors} = setup();
    const cause = {type: "AuthError", status: 403};
    const second = {...payload, data: {id: 2}};
    socket.connect();
    sink.shamefullySendNext(payload);
    channel.subscriptionPending = false;
    channel.emit("pusher:subscription_error", cause);
    sink.shamefullySendNext(second);

    assert.deepEqual(errors, [payload, second].map(payload => ({payload, reason: "subscription-error", cause})));
    errors.forEach(error => assert.equal(error.cause, cause));

    socket.changeState("connecting");
    socket.connect();
    channel.subscriptionPending = false;
    channel.emit("pusher:subscription_error");
    sink.shamefullySendNext(payload);
    assert.equal(errors.length, 3);
    assert.deepEqual(errors[2], {payload, reason: "subscription-error"});
});

test("reports later queued failures when a send error listener throws", ({mock}) => {
    const {sink, source, channel, errors} = setup();
    const report = mock.method(console, "error", () => {});
    const listenerError = new Error("listener failed");
    const input = {...payload};
    const second = {...payload, data: {id: 2}};
    source.selectSendErrors(payload.channelName).addListener({
        next: () => { throw listenerError; }
    });
    sink.shamefullySendNext(input);
    sink.shamefullySendNext(second);
    input.channelName = "private-other";

    const cause = {status: 403};
    channel.emit("pusher:subscription_error", cause);
    assert.deepEqual(errors, [payload, second].map(payload => ({payload, reason: "subscription-error", cause})));
    assert.deepEqual(report.mock.calls.map(call => call.arguments), [
        ["Pusher send error listener threw", listenerError],
        ["Pusher send error listener threw", listenerError]
    ]);
});

test("delivers each send failure past an earlier throwing selector and replays the latest", ({mock}) => {
    const sink = Stream.create();
    const source = makePusherDriver("key", {})(sink);
    const {channelName} = payload;
    const report = mock.method(console, "error", () => {});
    const listenerError = new Error("listener failed");
    const errors = [];
    const replayed = [];
    source.selectSendErrors(channelName).addListener({
        next: () => { throw listenerError; }
    });
    source.selectSendErrors(channelName).addListener({next: error => errors.push(error)});

    sink.shamefullySendNext(payload);
    source.selectSendErrors(channelName).addListener({next: error => replayed.push(error)});
    const second = {...payload, data: {id: 2}};
    sink.shamefullySendNext(second);

    const expected = [payload, second].map(payload => ({payload, reason: "channel-not-registered"}));
    assert.deepEqual(errors, expected);
    assert.deepEqual(replayed, expected);
    assert.deepEqual(report.mock.calls.map(call => call.arguments), [
        ["Pusher send error listener threw", listenerError],
        ["Pusher send error listener threw", listenerError]
    ]);
});

function queueTwoChannels(firstCount) {
    const failures = [];
    const context = setup(failure => failures.push(failure));
    const {sink, source, socket, errors} = context;
    const channelName = "private-other";
    source.select(channelName, "message").addListener({});
    source.selectSendErrors(channelName).addListener({next: error => errors.push(error)});
    const events = Array.from({length: firstCount + 100}, (_, data) => ({
        ...payload, channelName: data < firstCount ? payload.channelName : channelName, data
    }));
    events.forEach(event => sink.shamefullySendNext(event));
    socket.connect();
    return {...context, other: socket.channel(channelName), failures, events};
}

for (const reason of ["trigger-rejected", "trigger-error"]) {
    test(`shares the queued notification budget across channels for ${reason}`, t => {
        t.mock.timers.enable({apis: ["setTimeout"]});
        const {sink, source, channel, other, errors, failures, events} = queueTwoChannels(100);
        const cause = new Error("Invalid event");
        const trigger = () => {
            if (reason === "trigger-error") throw cause;
            return false;
        };
        channel.trigger = trigger;
        other.trigger = trigger;
        succeed(channel);
        succeed(other);

        const check = delivered => {
            assert.deepEqual(errors, delivered.map(payload =>
                reason === "trigger-error" ? {payload, reason, cause} : {payload, reason}
            ));
            assert.deepEqual(failures, delivered.map(payload =>
                reason === "trigger-error" ? {payload, reason, error: cause} : {payload, reason}
            ));
        };
        check(events.slice(0, 100));
        sink.shamefullySendNext(payload);
        check([...events.slice(0, 100), payload]);
        t.mock.timers.runAll();
        check([...events.slice(0, 100), payload, ...events.slice(100)]);
        source.dispose();
    });
}

test("keeps older subscription errors ahead of queued rejections and discards the rest on disposal", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const {source, channel, other, errors, failures, events} = queueTwoChannels(101);
    const cause = {status: 403};
    channel.emit("pusher:subscription_error", cause);
    other.trigger = () => false;
    succeed(other);
    assert.equal(errors.length, 100);
    assert.deepEqual(failures, []);

    setTimeout(() => source.dispose(), 0);
    t.mock.timers.runAll();
    const rejected = events.slice(101, 200).map(payload => ({payload, reason: "trigger-rejected"}));
    assert.deepEqual(errors, [
        ...events.slice(0, 101).map(payload => ({payload, reason: "subscription-error", cause})),
        ...rejected
    ]);
    assert.deepEqual(failures, rejected);
});

test("reports both a rejected queued trigger and a thrown immediate trigger", () => {
    const {sink, socket, channel, errors} = setup();
    sink.shamefullySendNext(payload);
    socket.connect();
    channel.trigger = () => false;
    succeed(channel);
    const cause = new Error("Invalid event");
    channel.trigger = () => { throw cause; };
    sink.shamefullySendNext(payload);
    assert.deepEqual(errors, [
        {payload, reason: "trigger-rejected"},
        {payload, reason: "trigger-error", cause}
    ]);
});

test("reports a synchronous send through the callback before error observers can subscribe", () => {
    const failures = [];
    const source = makePusherDriver("key", {}, failure => failures.push(failure))(Stream.of(payload));
    const errors = [];
    source.selectSendErrors(payload.channelName).addListener({next: error => errors.push(error)});
    assert.deepEqual(failures, [{payload, reason: "channel-not-found"}]);
    assert.deepEqual(errors, []);
});

test("sends a synchronous retry after the remaining queued events", async () => {
    const {sink, source, socket, channel, errors} = setup();
    const second = {...payload, data: {id: 2}};
    const third = {...payload, data: {id: 3}};
    channel.trigger = (event, data) => {
        channel.sent.push([event, data]);
        return channel.sent.length > 1;
    };
    source.selectSendErrors(payload.channelName).addListener({
        next: error => sink.shamefullySendNext(error.payload)
    });
    [payload, second, third].forEach(event => sink.shamefullySendNext(event));

    socket.connect();
    succeed(channel);

    await delay(0);
    assert.deepEqual(channel.sent, [payload, second, third, payload].map(event => [event.eventName, event.data]));
    assert.deepEqual(errors, [{payload, reason: "trigger-rejected"}]);
});

test("yields between batches when synchronous retries keep being rejected", async () => {
    const {sink, source, socket, channel, errors} = setup();
    channel.trigger = () => false;
    source.selectSendErrors(payload.channelName).addListener({
        next: error => {
            if (errors.length < 3) sink.shamefullySendNext(error.payload);
        }
    });
    sink.shamefullySendNext(payload);

    socket.connect();
    succeed(channel);
    assert.equal(errors.length, 1);
    await delay(0);
    assert.equal(errors.length, 2);
    await delay(0);
    assert.deepEqual(errors, Array(3).fill({payload, reason: "trigger-rejected"}));
});

test("yields between batches when immediate sends are retried synchronously", async () => {
    const {sink, source, socket, channel, errors} = setup();
    socket.connection.state = "connected";
    succeed(channel);
    channel.trigger = () => false;
    source.selectSendErrors(payload.channelName).addListener({
        next: error => {
            if (errors.length < 3) sink.shamefullySendNext(error.payload);
        }
    });

    sink.shamefullySendNext(payload);
    assert.equal(errors.length, 1);
    await delay(0);
    assert.equal(errors.length, 2);
    await delay(0);
    assert.deepEqual(errors, Array(3).fill({payload, reason: "trigger-rejected"}));
});

test("reports queued sends when the connection becomes unavailable", () => {
    const {sink, socket, channel, errors} = setup();
    sink.shamefullySendNext(payload);
    socket.connection.state = "unavailable";
    socket.connection.emit("unavailable");
    assert.deepEqual(errors, [{payload, reason: "connection-unavailable", cause: "unavailable"}]);
    succeed(channel);
    assert.deepEqual(channel.sent, []);
});

const preflightFailures = [
    ["the channel is unregistered", {reason: "channel-not-registered"}, ({sink, socket}) => {
        socket.channels.delete(payload.channelName);
        sink.shamefullySendNext(payload);
    }],
    ["the subscription has failed", {reason: "subscription-error"}, ({sink, socket, channel}) => {
        socket.connect();
        channel.subscriptionPending = false;
        channel.emit("pusher:subscription_error");
        sink.shamefullySendNext(payload);
    }],
    ["the connection is unavailable", {reason: "connection-unavailable", cause: "unavailable"}, ({sink, socket}) => {
        socket.connection.state = "unavailable";
        sink.shamefullySendNext(payload);
    }],
    ["a queued send fails on disconnect", {reason: "connection-unavailable", cause: "unavailable"}, ({sink, socket}) => {
        sink.shamefullySendNext(payload);
        socket.connection.state = "unavailable";
        socket.connection.emit("unavailable");
    }]
];

preflightFailures.forEach(([path, failure, send]) => {
    test(`yields on synchronous retries when ${path}`, async () => {
        const context = setup();
        const {sink, source, channel, errors} = context;
        source.selectSendErrors(payload.channelName).addListener({
            next: error => {
                if (errors.length < 3) sink.shamefullySendNext(error.payload);
            }
        });
        const expected = {payload, ...failure};

        send(context);
        assert.deepEqual(errors, [expected]);
        await delay(0);
        assert.deepEqual(errors, [expected, expected]);
        await delay(0);
        assert.deepEqual(errors, [expected, expected, expected]);
        assert.deepEqual(channel.sent, []);
    });
});

test("scopes failure selection to the isolated channel", () => {
    const sink = Stream.create();
    const source = makePusherDriver("key", {})(sink);
    const isolated = source.isolateSource(source, "component");
    isolated.select("private-room", "message").addListener({});
    const errors = [];
    isolated.selectSendErrors("private-room").addListener({next: error => errors.push(error)});
    source.isolateSink(Stream.of(payload), "component").addListener({
        next: scopedPayload => sink.shamefullySendNext(scopedPayload)
    });
    const channelName = "private-component.room";
    const cause = {status: 403};
    FakePusher.instance.channel(channelName).emit("pusher:subscription_error", cause);
    assert.deepEqual(errors, [{payload, reason: "subscription-error", cause}]);
    assert.equal(errors[0].cause, cause);
});

test("preserves shared send errors from a custom isolated source", () => {
    const source = makePusherDriver("key", {})(Stream.never());
    const shared = {payload: {...payload, channelName: "private-team.room"}, reason: "trigger-rejected"};
    const team = source.isolateSource({selectSendErrors: () => Stream.of(shared)}, "team");
    const local = [];
    team.selectSendErrors(payload.channelName).addListener({next: error => local.push(error)});

    assert.deepEqual(local, [{payload, reason: shared.reason}]);
    assert.notEqual(local[0], shared);
    assert.notEqual(local[0].payload, shared.payload);
    assert.equal(shared.payload.channelName, "private-team.room");
});

test("reuses each selector's error and payload snapshots for isolated delivery and replay", ({mock}) => {
    const sink = Stream.create();
    const failures = [];
    const source = makePusherDriver("key", {}, failure => failures.push(failure))(sink);
    const team = source.isolateSource(source, "team");
    const chat = team.isolateSource(team, "chat");
    const channelName = "private-team.chat.room";
    const selectRoot = source.selectSendErrors.bind(source);
    const snapshots = [];
    mock.method(source, "selectSendErrors", name => selectRoot(name).debug(error => {
        snapshots.push([error, error.payload]);
    }));

    const local = [];
    const observe = () => chat.selectSendErrors(payload.channelName).addListener({next: error => local.push(error)});
    observe();
    chat.select(payload.channelName, "message").addListener({});
    const socket = FakePusher.instance;
    const channel = socket.channel(channelName);
    socket.connect();
    succeed(channel);
    channel.trigger = () => false;
    const outgoing = {...payload, channelName};
    for (let i = 0; i < 1000; i++) sink.shamefullySendNext(outgoing);

    assert.equal(local.length, 1000);
    local.at(-1).reason = "changed";
    local.at(-1).payload.channelName = "changed";
    observe();
    assert.equal(local.length, 1001);
    assert.deepEqual(local.at(-1), {payload, reason: "trigger-rejected"});
    assert.equal(snapshots.length, local.length);
    local.forEach((error, index) => {
        assert.equal(error, snapshots[index][0]);
        assert.equal(error.payload, snapshots[index][1]);
    });

    const root = [];
    selectRoot(channelName).addListener({next: error => root.push(error)});
    const expected = {payload: outgoing, reason: "trigger-rejected"};
    assert.deepEqual(root, [expected]);
    assert.deepEqual(failures.at(-1), expected);
});

for (const scopes of [["team"], ["team", "chat"]]) {
    test(`retries a rejected send through the same isolated sink under ${scopes.join(".")}`, async () => {
        const sink = Stream.create();
        const localSink = Stream.create();
        const failures = [];
        const source = makePusherDriver("key", {}, failure => failures.push(failure))(sink);
        const isolated = scopes.reduce((parent, scope) => parent.isolateSource(parent, scope), source);
        forward(scopes.reduceRight((child, scope) => source.isolateSink(child, scope), localSink), sink);

        const channelName = `private-${scopes.join(".")}.room`;
        isolated.select(payload.channelName, "message").addListener({});
        const rootErrors = [];
        const localErrors = [];
        isolated.selectSendErrors(payload.channelName).take(1).addListener({
            next: error => {
                localErrors.push(error);
                localSink.shamefullySendNext(error.payload);
            }
        });
        source.selectSendErrors(channelName).addListener({next: error => rootErrors.push(error)});

        const socket = FakePusher.instance;
        const channel = socket.channel(channelName);
        channel.trigger = (event, data) => {
            channel.sent.push([event, data]);
            return channel.sent.length > 1;
        };
        socket.connect();
        succeed(channel);
        localSink.shamefullySendNext(payload);

        await delay(0);
        assert.deepEqual(localErrors, [{payload, reason: "trigger-rejected"}]);
        const physicalError = {payload: {...payload, channelName}, reason: "trigger-rejected"};
        assert.deepEqual(rootErrors, [physicalError]);
        assert.deepEqual(failures, [physicalError]);
        assert.deepEqual(channel.sent, Array(2).fill([payload.eventName, payload.data]));
    });
}

test("reports a send after a subscription failed synchronously", () => {
    const sink = Stream.create();
    const source = makePusherDriver("key", {})(sink);
    const socket = FakePusher.instance;
    socket.connect();
    const subscribe = socket.subscribe.bind(socket);
    socket.subscribe = name => {
        const channel = subscribe(name);
        channel.subscriptionPending = false;
        channel.emit?.("pusher:subscription_error");
        return channel;
    };
    source.select(payload.channelName, "message").addListener({});
    const errors = [];
    source.selectSendErrors(payload.channelName).addListener({next: error => errors.push(error)});
    sink.shamefullySendNext(payload);
    assert.deepEqual(errors, [{payload, reason: "subscription-error"}]);
    assert.deepEqual(socket.channel(payload.channelName).sent, []);
});

test("expires queued sends when no subscription lifecycle event arrives", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const {sink, socket, channel, errors} = setup();
    sink.shamefullySendNext(payload);
    socket.connect();

    t.mock.timers.tick(19_999);
    assert.deepEqual(errors, []);
    t.mock.timers.tick(1);
    assert.deepEqual(errors, [{
        payload, reason: "subscription-error", cause: new Error("Channel subscription confirmation timed out")
    }]);

    succeed(channel);
    assert.deepEqual(channel.sent, []);
    sink.shamefullySendNext(payload);
    assert.deepEqual(channel.sent, [[payload.eventName, payload.data]]);
});

test("keeps a full queue counted across transport closure and reconnection", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const {sink, socket, channel, errors} = setup();
    const transport = new EventEmitter();
    transport.bind = transport.on;
    transport.unbind = transport.off;
    socket.connection.connection = transport;
    socket.connect();
    const backlog = Array.from({length: pendingCapacity}, (_, data) => ({...payload, data}));
    backlog.forEach(event => sink.shamefullySendNext(event));

    socket.connection.connection = null;
    transport.emit("closed");
    socket.changeState("connecting");
    t.mock.timers.tick(20_000);
    sink.shamefullySendNext(payload);
    assert.deepEqual(errors, [{payload, reason: "queue-overflow"}]);

    attachMockTransport(socket.connection);
    socket.connect();
    succeed(channel);
    t.mock.timers.tick(0);
    assert.deepEqual(channel.sent, backlog.map(event => [event.eventName, event.data]));
});

test("starts the queued send deadline only when a replacement transport connects", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const {sink, socket, errors} = setup();
    socket.connect();
    socket.connection.connection = null;
    sink.shamefullySendNext(payload);
    t.mock.timers.tick(20_000);
    assert.deepEqual(errors, []);

    socket.changeState("connecting");
    attachMockTransport(socket.connection);
    socket.connect();
    t.mock.timers.tick(19_999);
    assert.deepEqual(errors, []);
    t.mock.timers.tick(1);
    assert.deepEqual(errors, [{
        payload, reason: "subscription-error", cause: new Error("Channel subscription confirmation timed out")
    }]);
});

test("pauses a batch when a trigger starts reconnection and resumes in order after resubscription", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const {sink, socket, channel, errors} = setup();
    channel.trigger = (event, data) => {
        channel.sent.push([event, data]);
        if (channel.sent.length === 1) socket.changeState("connecting");
        return true;
    };
    const send = data => sink.shamefullySendNext({...payload, data});
    [1, 2, 3].forEach(send);
    socket.connect();
    succeed(channel);
    assert.deepEqual(channel.sent, [[payload.eventName, 1]]);

    send(4);
    socket.connect();
    assert.deepEqual(channel.sent, [[payload.eventName, 1]]);
    succeed(channel);
    t.mock.timers.runAll();
    assert.deepEqual(channel.sent, [1, 2, 3, 4].map(data => [payload.eventName, data]));
    assert.deepEqual(errors, []);
});

function queueAcrossChannels(count, size) {
    const {sink, source, socket, errors} = setup();
    const values = Array.from({length: size}, (_, data) => data);
    const channels = Array.from({length: count}, (_, index) => {
        const channelName = index === 0 ? payload.channelName : `private-room-${index}`;
        if (index > 0) source.select(channelName, "message").addListener({});
        values.forEach(data => sink.shamefullySendNext({...payload, channelName, data}));
        return socket.channel(channelName);
    });
    socket.connect();
    return {sink, source, socket, channels, errors};
}

test("sends immediately after reconnecting before a discarded batch resumes", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const {sink, socket, channels: [channel], errors} = queueAcrossChannels(1, 101);
    succeed(channel);
    assert.equal(channel.sent.length, 100);

    socket.changeState("unavailable");
    assert.deepEqual(errors, [{
        payload: {...payload, data: 100}, reason: "connection-unavailable", cause: "unavailable"
    }]);
    socket.changeState("connecting");
    socket.connect();
    succeed(channel);
    sink.shamefullySendNext(payload);

    assert.deepEqual(channel.sent[100], [payload.eventName, payload.data]);
    t.mock.timers.runAll();
    assert.equal(channel.sent.length, 101);
});

test("a failed subscription loses its deferred turn when its queue is replaced", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const {sink, channels} = queueAcrossChannels(3, 101);
    const [first, replaced, other] = channels;
    channels.forEach(succeed);
    const order = [];
    first.trigger = () => {
        replaced.subscribed = false;
        replaced.emit("pusher:subscription_error");
        succeed(replaced);
        sink.shamefullySendNext({...payload, channelName: replaced.name, data: "new"});
        return true;
    };
    replaced.trigger = (_event, data) => {
        order.push(data);
        if (data === "new") sink.shamefullySendNext({...payload, channelName: replaced.name, data: "nested"});
        return true;
    };
    other.trigger = (_event, data) => order.push(data);

    t.mock.timers.runAll();
    // The first channel uses one send, leaving 99 for the other channel before the nested send.
    assert.deepEqual(order, ["new", ...Array.from({length: 99}, (_, id) => id), "nested", 99, 100]);
});

test("shares the queued send budget across synchronous subscription successes", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const {channels} = queueAcrossChannels(10, 100);
    channels.forEach(succeed);
    assert.equal(channels.reduce((total, channel) => total + channel.sent.length, 0), 100);

    t.mock.timers.runAll();
    const expected = Array.from({length: 100}, (_, data) => [payload.eventName, data]);
    channels.forEach(channel => assert.deepEqual(channel.sent, expected));
});

test("visits each deferred channel once across full send batches", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const {source, channels} = queueAcrossChannels(1000, 1);
    const deferred = source.pending.deferred;
    let visits = 0;
    t.mock.method(deferred, Symbol.iterator, function* () {
        for (const entry of this.entries()) {
            visits++;
            yield entry;
        }
    });
    const resume = source.pending.resumeDeferred.bind(source.pending);
    const batches = [[]];
    t.mock.method(source.pending, "resumeDeferred", function* () {
        if (deferred.size) batches.push([]);
        yield* resume();
    });
    channels.forEach(channel => {
        channel.trigger = () => {
            batches.at(-1).push(channel.name);
            return true;
        };
        succeed(channel);
    });

    assert.equal(batches[0].length, 100);
    t.mock.timers.runAll();
    assert.deepEqual(batches.map(batch => batch.length), Array(10).fill(100));
    assert.deepEqual(batches.flat(), channels.map(channel => channel.name));
    assert.equal(visits, 900);
});

test("skips a deferred channel until it is ready again", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const {channels} = queueAcrossChannels(3, 100);
    channels.forEach(succeed);
    const [, paused, ready] = channels;
    paused.subscribed = false;
    t.mock.timers.runAll();
    assert.deepEqual(paused.sent, []);
    assert.equal(ready.sent.length, 100);

    succeed(paused);
    assert.deepEqual(paused.sent, ready.sent);
});

test("keeps immediate sends synchronous and cancels deferred channels on disposal", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const {sink, source, channels} = queueAcrossChannels(3, 60);
    const [first, second, third] = channels;
    channels.forEach(succeed);
    sink.shamefullySendNext({...payload, channelName: first.name});
    assert.deepEqual(first.sent[60], [payload.eventName, payload.data]);
    assert.equal(second.sent.length, 40);
    source.dispose();
    t.mock.timers.runAll();
    assert.equal(second.sent.length, 40);
    assert.deepEqual(third.sent, []);
});

test("yields while draining a large backlog and keeps synchronous retries at the tail", async () => {
    const {sink, source, socket, channel, errors} = setup();
    const backlog = Array.from({length: 1_000}, (_, data) => ({...payload, data}));
    const sent = [];
    let finish;
    const drained = new Promise(resolve => { finish = resolve; });
    channel.trigger = (_event, data) => {
        sent.push(data);
        if (sent.length === backlog.length + 1) finish();
        return sent.length > 1;
    };
    source.selectSendErrors(payload.channelName).addListener({
        next: error => sink.shamefullySendNext(error.payload)
    });
    backlog.forEach(event => sink.shamefullySendNext(event));

    socket.connect();
    const betweenBatches = delay(0).then(() => sent.length);
    succeed(channel);

    assert.equal(await betweenBatches, 100);
    await drained;
    assert.deepEqual(sent, [...backlog.map(event => event.data), 0]);
    assert.deepEqual(errors, [{payload: backlog[0], reason: "trigger-rejected"}]);
});

test("reports only unsent events when the connection becomes unavailable between batches", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const {sink, socket, channel, errors} = setup();
    const backlog = Array.from({length: 300}, (_, data) => ({...payload, data}));
    backlog.forEach(event => sink.shamefullySendNext(event));

    socket.connect();
    setTimeout(() => socket.changeState("unavailable"), 0);
    succeed(channel);
    t.mock.timers.runAll();

    assert.deepEqual(channel.sent, backlog.slice(0, 100).map(event => [event.eventName, event.data]));
    assert.deepEqual(errors, backlog.slice(100).map(payload => ({
        payload, reason: "connection-unavailable", cause: "unavailable"
    })));
});
