const assert = require("node:assert/strict");
const {EventEmitter} = require("node:events");
const {test} = require("node:test");
const Stream = require("xstream").default;

const pusherModule = require.resolve("pusher-js");
require("pusher-js");

class FakePusher {
    config = {};

    constructor() {
        this.channels = new Map();
        this.channels.add = name => this.addChannel(name);
        this.connection = new EventEmitter();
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
            subscribed: false,
            subscriptionPending: false,
            sent: [],
            bind_global(callback) { this.emit = callback; },
            bind() {},
            trigger(event, data) { this.sent.push([event, data]); return true; }
        };
        this.channels.set(name, channel);
        return channel;
    }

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
    const {sink, channel, errors} = setup();
    const second = {...payload, data: {id: 2}};
    forward(Stream.of(payload, second), sink);
    const cause = {type: "AuthError", status: 403};
    channel.emit("pusher:subscription_error", cause);
    assert.deepEqual(errors, [payload, second].map(payload => ({payload, reason: "subscription-error", cause})));
    succeed(channel);
    assert.deepEqual(channel.sent, []);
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

    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(channel.sent, [payload, second, third, payload].map(event => [event.eventName, event.data]));
    assert.deepEqual(errors, [{payload, reason: "trigger-rejected"}]);
});

test("yields during a large backlog and sends synchronous retries in FIFO order", {timeout: 5_000}, async () => {
    const size = 1_000;
    const sent = [];
    const {sink, socket, channel} = setup(failure => sink.shamefullySendNext(failure.payload));
    const backlog = Array.from({length: size}, (_, index) => index);
    const drained = new Promise(resolve => {
        channel.trigger = (_event, data) => {
            sent.push(data);
            if (sent.length === size + 2) resolve();
            return sent.length !== 1;
        };
    });
    backlog.forEach(data => sink.shamefullySendNext({...payload, data}));
    socket.connect();
    const betweenBatches = new Promise(resolve => setTimeout(() => resolve(sent.length), 0));

    succeed(channel);
    assert.ok(sent.length > 0 && sent.length < size);
    sink.shamefullySendNext({...payload, data: "new send"});

    assert.ok(await betweenBatches < size);
    await drained;
    assert.deepEqual(sent, [...backlog, 0, "new send"]);
});

test("stops a scheduled drain when the connection becomes unavailable", async () => {
    const {sink, socket, channel, errors} = setup();
    const backlog = Array.from({length: 1_000}, (_, data) => ({...payload, data}));
    socket.connect();
    backlog.forEach(event => sink.shamefullySendNext(event));

    succeed(channel);
    const sentCount = channel.sent.length;
    assert.ok(sentCount > 0 && sentCount < backlog.length);
    socket.changeState("unavailable");

    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(channel.sent.length, sentCount);
    assert.deepEqual(errors, backlog.slice(sentCount).map(payload => ({
        payload, reason: "connection-unavailable", cause: "unavailable"
    })));
});

test("pauses the backlog when the channel loses its subscription", {timeout: 5_000}, async () => {
    const {sink, socket, channel, errors} = setup();
    const backlog = Array.from({length: 1_000}, (_, data) => ({...payload, data}));
    const drained = new Promise(resolve => {
        channel.trigger = (event, data) => {
            channel.sent.push([event, data]);
            if (channel.sent.length === backlog.length) resolve();
            return true;
        };
    });
    socket.connect();
    backlog.forEach(event => sink.shamefullySendNext(event));
    succeed(channel);
    const sentCount = channel.sent.length;
    channel.subscribed = false;

    await new Promise(resolve => setTimeout(resolve, 0));
    assert.ok(sentCount > 0 && sentCount < backlog.length);
    assert.equal(channel.sent.length, sentCount);

    succeed(channel);
    await drained;
    assert.deepEqual(channel.sent, backlog.map(event => [event.eventName, event.data]));
    assert.deepEqual(errors, []);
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
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(errors.length, 2);
    await new Promise(resolve => setTimeout(resolve, 0));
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
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(errors.length, 2);
    await new Promise(resolve => setTimeout(resolve, 0));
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
        await new Promise(resolve => setTimeout(resolve, 0));
        assert.deepEqual(errors, [expected, expected]);
        await new Promise(resolve => setTimeout(resolve, 0));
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

        await new Promise(resolve => setTimeout(resolve, 0));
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
    const betweenBatches = new Promise(resolve => setTimeout(() => resolve(sent.length), 0));
    succeed(channel);

    assert.equal(await betweenBatches, 100);
    await drained;
    assert.deepEqual(sent, [...backlog.map(event => event.data), 0]);
    assert.deepEqual(errors, [{payload: backlog[0], reason: "trigger-rejected"}]);
});

test("reports only unsent events when the connection becomes unavailable between batches", async () => {
    const {sink, socket, channel, errors} = setup();
    const backlog = Array.from({length: 300}, (_, data) => ({...payload, data}));
    backlog.forEach(event => sink.shamefullySendNext(event));

    socket.connect();
    setTimeout(() => socket.changeState("unavailable"), 0);
    succeed(channel);
    await new Promise(resolve => setTimeout(resolve, 0));

    assert.deepEqual(channel.sent, backlog.slice(0, 100).map(event => [event.eventName, event.data]));
    assert.deepEqual(errors, backlog.slice(100).map(payload => ({
        payload, reason: "connection-unavailable", cause: "unavailable"
    })));
});
