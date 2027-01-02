const assert = require("node:assert/strict");
const {test} = require("node:test");
const attachMockTransport = require("./mock-transport.cjs");
const {setTimeout: delay} = require("node:timers/promises");
const Pusher = require("pusher-js");
const Stream = require("xstream").default;
const {makePusherDriver} = require("../dist");

const missing = {channelName: "private-outbox", eventName: "client-message", data: {}};
const valid = {channelName: "private-room", eventName: "client-message", data: {text: "Hello"}};

test("reports a send to a missing channel and processes the next payload", ({mock}) => {
    const {failures, sent, sink, source} = setupDriver(mock);
    source.select(missing.channelName, "message");

    assert.equal(Pusher.instances.at(-1).channel(missing.channelName), undefined);
    sink.shamefullySendNext(null);
    sink.shamefullySendNext(missing);
    sink.shamefullySendNext(valid);

    assert.deepEqual(failures, [{payload: missing, reason: "channel-not-found"}]);
    assert.equal(Pusher.instances.at(-1).channel(missing.channelName), undefined);
    assert.deepEqual(sent, [[valid.eventName, valid.data, valid.channelName]]);
});

test("skips the failure callback when a send-error listener disposes the driver", ({mock}) => {
    const {failures, sink, source} = setupDriver(mock);
    const errors = [];
    source.selectSendErrors(missing.channelName).addListener({
        next: error => {
            errors.push(error);
            source.dispose();
        }
    });

    sink.shamefullySendNext(missing);

    assert.deepEqual(errors, [{payload: missing, reason: "channel-not-registered"}]);
    assert.deepEqual(failures, []);
});

test("calls the failure callback once after stream delivery while the driver is active", t => {
    const notifications = [];
    const {sink, source} = setupDriver(t.mock, {
        onSendFailure: failure => notifications.push(failure)
    });
    t.after(() => source.dispose());
    source.selectSendErrors(missing.channelName).addListener({next: error => notifications.push(error)});

    sink.shamefullySendNext(missing);

    assert.deepEqual(notifications, [
        {payload: missing, reason: "channel-not-registered"},
        {payload: missing, reason: "channel-not-found"}
    ]);
});

test("continues after an invalid event and a missing channel when no callback is supplied", ({mock}) => {
    const {sent, sink} = setupDriver(mock, {onSendFailure: undefined});

    sink.shamefullySendNext({...valid, eventName: "message"});

    sink.shamefullySendNext(missing);
    sink.shamefullySendNext(valid);

    assert.deepEqual(sent, [[valid.eventName, valid.data, valid.channelName]]);
});

test("nested invalid events leave deferred capacity for send errors without a failure callback", t => {
    const {sink, source} = setupDriver(t.mock, {onSendFailure: undefined});
    t.after(() => source.dispose());
    t.mock.timers.enable({apis: ["setTimeout"]});
    const errors = [];
    const invalid = {...missing, eventName: "message"};
    const nested = {...missing, data: "nested"};
    source.selectSendErrors(missing.channelName).addListener({
        next: error => {
            errors.push(error);
            if (errors.length !== 1) return;
            for (let i = 0; i < 1000; i++) sink.shamefullySendNext(invalid);
            sink.shamefullySendNext(nested);
        }
    });

    sink.shamefullySendNext(missing);
    assert.equal(errors.length, 1);
    assert.equal(source.failures.queue.length, 1);
    t.mock.timers.tick(0);
    assert.deepEqual(errors, [missing, nested].map(payload => ({payload, reason: "channel-not-registered"})));
});

test("delivers send errors without creating failure snapshots when no callback is supplied", t => {
    const {sink, source} = setupDriver(t.mock, {onSendFailure: undefined});
    t.after(() => source.dispose());
    const createFailure = t.mock.method(source, "createSendFailure");
    const rejected = {...valid, eventName: "client-reject"};
    const broken = {...valid, eventName: "client-error"};
    const errors = [];
    source.selectSendErrors(missing.channelName).addListener({next: error => errors.push(error)});
    source.selectSendErrors(valid.channelName).addListener({next: error => errors.push(error)});

    sink.shamefullySendNext(missing);
    sink.shamefullySendNext(rejected);
    sink.shamefullySendNext(broken);

    assert.deepEqual(errors, [
        {payload: missing, reason: "channel-not-registered"},
        {payload: rejected, reason: "trigger-rejected"},
        {payload: broken, reason: "trigger-error", cause: triggerError}
    ]);
    assert.equal(createFailure.mock.callCount(), 0);
});

test("reports failures on unobserved channels without retaining send error entries", ({mock}) => {
    const {failures, sink, source} = setupDriver(mock);
    const payloads = Array.from({length: 20}, (_, i) => ({...missing, channelName: `private-missing-${i}`}));

    source.selectSendErrors(payloads[0].channelName);
    assert.equal(source.sendErrors.size, 0);
    payloads.forEach(payload => sink.shamefullySendNext(payload));

    assert.equal(source.sendErrors.size, 0);
    assert.deepEqual(failures, payloads.map(payload => ({payload, reason: "channel-not-found"})));
});

test("skips mapping snapshots for repeated failures with one send error selector", t => {
    const {sink, source} = setupDriver(t.mock, {onSendFailure: undefined});
    t.after(() => source.dispose());
    const next = t.mock.fn();
    source.selectSendErrors(missing.channelName).addListener({next});
    const {selectors} = source.sendErrors.get(missing.channelName);
    const snapshot = selectors.snapshot();
    snapshot.map = t.mock.fn(snapshot.map);

    for (let i = 0; i < 1000; i++) sink.shamefullySendNext(missing);

    assert.equal(next.mock.callCount(), 1000);
    assert.equal(snapshot.map.mock.callCount(), 0);
});

test("snapshots send error selectors once per membership change", ({mock}) => {
    mock.timers.enable({apis: ["setTimeout"]});
    const {sink, source} = setupDriver(mock);
    const observe = () => source.selectSendErrors(missing.channelName).subscribe({next: () => {}});
    const first = observe();
    const {selectors} = source.sendErrors.get(missing.channelName);
    const iterate = mock.method(selectors.active, Symbol.iterator);
    const failTwice = () => {
        sink.shamefullySendNext(missing);
        sink.shamefullySendNext(missing);
    };

    failTwice();
    assert.equal(iterate.mock.callCount(), 1);
    const second = observe();
    failTwice();
    assert.equal(iterate.mock.callCount(), 2);
    first.unsubscribe();
    mock.timers.tick(0);
    failTwice();
    assert.equal(iterate.mock.callCount(), 3);
    second.unsubscribe();
    mock.timers.tick(0);
    assert.equal(source.sendErrors.size, 0);
});

test("a reentrant send error selector gets one replay and joins the next dispatch in order", ({mock}) => {
    const {sink, source} = setupDriver(mock);
    const received = [];
    const observe = name => source.selectSendErrors(missing.channelName).addListener({
        next: error => received.push([name, error.payload.eventName])
    });
    source.selectSendErrors(missing.channelName).addListener({
        next: error => {
            received.push(["first", error.payload.eventName]);
            error.payload.eventName = "client-mutated";
            if (received.length === 1) observe("late");
        }
    });
    observe("second");

    sink.shamefullySendNext(missing);
    sink.shamefullySendNext({...missing, eventName: "client-next"});

    assert.deepEqual(received, [
        ["first", missing.eventName], ["late", missing.eventName], ["second", missing.eventName],
        ["first", "client-next"], ["second", "client-next"], ["late", "client-next"]
    ]);
});

for (const isolated of [false, true]) {
    test(`replays the current error once across ${isolated ? "isolated" : "root"} selectors during dispatch`, t => {
        const {sink, source} = setupDriver(t.mock);
        t.after(() => source.dispose());
        const owner = isolated ? source.isolateSource(source, "team") : source;
        const channelName = isolated ? "private-team.outbox" : missing.channelName;
        const select = () => owner.selectSendErrors(missing.channelName);
        const second = select();
        const received = [];
        const record = name => ({next: ({payload}) => received.push([name, payload.channelName, payload.data])});
        select().addListener({
            next: ({payload}) => {
                if (payload.data !== 2) return;
                second.take(1).addListener(record("once"));
                second.addListener(record("reused"));
                select().addListener(record("fresh"));
                received.push("callback finished");
            }
        });
        second.addListener(record("original"));

        for (const data of [1, 2, 3]) sink.shamefullySendNext({...missing, channelName, data});

        assert.deepEqual(received, [
            ["original", missing.channelName, 1],
            ["once", missing.channelName, 2],
            ["reused", missing.channelName, 2],
            ["fresh", missing.channelName, 2],
            "callback finished",
            ["original", missing.channelName, 2],
            ["original", missing.channelName, 3],
            ["reused", missing.channelName, 3],
            ["fresh", missing.channelName, 3]
        ]);
    });
}

test("shares send errors until the last selector stops and can observe again", ({mock}) => {
    mock.timers.enable({apis: ["setTimeout"]});
    const {sink, source} = setupDriver(mock);
    const first$ = source.selectSendErrors(missing.channelName);
    const second$ = source.selectSendErrors(missing.channelName);
    const first = [];
    const second = [];
    const error = {payload: missing, reason: "channel-not-registered"};
    assert.equal(source.sendErrors.size, 0);

    const firstSubscription = first$.subscribe({next: value => first.push(value)});
    sink.shamefullySendNext(missing);
    const secondSubscription = second$.subscribe({next: value => second.push(value)});
    assert.deepEqual(first, [error]);
    assert.deepEqual(second, [error]);

    firstSubscription.unsubscribe();
    mock.timers.tick(0);
    assert.equal(source.sendErrors.size, 1);
    sink.shamefullySendNext({...missing, channelName: "private-other"});
    sink.shamefullySendNext(missing);
    assert.deepEqual(first, [error]);
    assert.deepEqual(second, [error, error]);

    secondSubscription.unsubscribe();
    mock.timers.tick(0);
    assert.equal(source.sendErrors.size, 0);
    sink.shamefullySendNext(missing);
    const restarted = first$.subscribe({next: value => first.push(value)});
    assert.deepEqual(first, [error]);
    sink.shamefullySendNext(missing);
    assert.deepEqual(first, [error, error]);
    restarted.unsubscribe();
    mock.timers.tick(0);
    assert.equal(source.sendErrors.size, 0);
});

test("reports callback exceptions and processes the next payload", ({mock}) => {
    const error = new Error("reporting failed");
    const onSendFailure = mock.fn(() => {
        throw error;
    });
    const report = mock.method(console, "error", () => {});
    const {sent, sink} = setupDriver(mock, {onSendFailure});
    const trigger = mock.method(Pusher.instances.at(-1).channel(valid.channelName), "trigger");

    assert.doesNotThrow(() => {
        sink.shamefullySendNext(missing);
        sink.shamefullySendNext(valid);
    });

    assert.deepEqual(onSendFailure.mock.calls.map(call => call.arguments), [
        [{payload: missing, reason: "channel-not-found"}]
    ]);
    assert.deepEqual(report.mock.calls.map(call => call.arguments), [
        ["Pusher onSendFailure callback threw", error]
    ]);
    assert.deepEqual(trigger.mock.calls.map(call => call.arguments), [[valid.eventName, valid.data]]);
    assert.deepEqual(sent, [[valid.eventName, valid.data, valid.channelName]]);
});

test("sends while an async failure callback is pending and reports its rejection once", async t => {
    const error = new Error("reporting failed");
    const {promise, resolve} = Promise.withResolvers();
    const onSendFailure = t.mock.fn(async () => {
        await promise;
        throw error;
    });
    const report = t.mock.method(console, "error", () => {});
    const {channel, sink, source} = setupDriver(t.mock, {onSendFailure});
    t.after(() => source.dispose());
    const trigger = t.mock.method(channel, "trigger");

    sink.shamefullySendNext(missing);
    assert.equal(onSendFailure.mock.callCount(), 1);
    sink.shamefullySendNext(valid);
    assert.deepEqual(trigger.mock.calls.map(call => call.arguments), [[valid.eventName, valid.data]]);
    assert.equal(report.mock.callCount(), 0);

    resolve();
    await delay(0);
    assert.deepEqual(report.mock.calls.map(call => call.arguments), [
        ["Pusher onSendFailure callback threw", error]
    ]);
});

test("reports Pusher trigger failures and processes later payloads", ({mock}) => {
    const {failures, sent, sink} = setupDriver(mock);
    const rejected = {...valid, eventName: "client-reject"};
    const broken = {...valid, eventName: "client-error"};
    const invalid = {...valid, eventName: "message"};
    const invalidOnMissingChannel = {...missing, eventName: "message"};

    sink.shamefullySendNext(rejected);
    sink.shamefullySendNext(broken);
    sink.shamefullySendNext(invalid);
    sink.shamefullySendNext(invalidOnMissingChannel);
    sink.shamefullySendNext(valid);

    assert.deepEqual(failures[0], {payload: rejected, reason: "trigger-rejected"});
    assert.deepEqual(failures[1], {payload: broken, reason: "trigger-error", error: triggerError});
    assert.deepEqual(failures[2], {payload: invalid, reason: "invalid-event-name"});
    assert.deepEqual(failures[3], {payload: invalidOnMissingChannel, reason: "invalid-event-name"});
    assert.equal(failures.length, 4);
    assert.deepEqual(sent, [
        [rejected.eventName, rejected.data, rejected.channelName],
        [broken.eventName, broken.data, broken.channelName],
        [valid.eventName, valid.data, valid.channelName]
    ]);
});

test("isolates active and replayed send errors and the callback from selector mutations", t => {
    const {failures, sink, source} = setupDriver(t.mock);
    t.after(() => source.dispose());
    const rejected = {...valid, eventName: "client-reject"};
    const expected = {payload: {...rejected}, reason: "trigger-rejected"};
    const callbackCounts = [];
    const activeErrors = [];
    const replayedErrors = [];
    source.selectSendErrors(rejected.channelName).addListener({
        next: error => {
            callbackCounts.push(failures.length);
            error.reason = "subscription-error";
            error.payload.channelName = "private-other";
        }
    });
    source.selectSendErrors(rejected.channelName).addListener({next: error => activeErrors.push(error)});

    sink.shamefullySendNext(rejected);
    source.selectSendErrors(rejected.channelName).addListener({next: error => replayedErrors.push(error)});

    assert.deepEqual(callbackCounts, [0]);
    assert.deepEqual(activeErrors, [expected]);
    assert.deepEqual(replayedErrors, [expected]);
    assert.deepEqual(failures, [expected]);
    assert.equal(activeErrors[0].payload.data, rejected.data);
    assert.equal(replayedErrors[0].payload.data, rejected.data);
    assert.equal(failures[0].payload.data, rejected.data);
});

test("unsubscribes channels whose only send failed after the last listener leaves", async t => {
    for (const eventName of ["client-reject", "client-error"]) {
        await t.test(eventName, async ({mock}) => {
            const {sink, source, subscription} = setupDriver(mock);
            const pusher = Pusher.instances.at(-1);

            sink.shamefullySendNext({...valid, eventName});
            subscription.unsubscribe();
            await delay(0);

            assert.equal(pusher.channel(valid.channelName), undefined);
            source.dispose();
        });
    }
});

test("retains a channel after an accepted send and subsequent failed sends", async ({mock}) => {
    const {sink, source, subscription} = setupDriver(mock);
    const pusher = Pusher.instances.at(-1);
    const channel = pusher.channel(valid.channelName);

    sink.shamefullySendNext(valid);
    sink.shamefullySendNext({...valid, eventName: "client-reject"});
    sink.shamefullySendNext({...valid, eventName: "client-error"});
    subscription.unsubscribe();
    await delay(0);

    assert.equal(pusher.channel(valid.channelName), channel);
    source.dispose();
});

const triggerError = new Error("Pusher could not send the event");

function setupDriver(mock, options) {
    const failures = [];
    const sent = [];
    mock.method(Pusher.prototype, "connect", () => {});
    mock.method(Pusher.prototype, "send_event", (...args) => {
        sent.push(args);
        if (args[0] === "client-error") throw triggerError;
        return args[0] !== "client-reject";
    });

    const {onSendFailure} = options ?? {onSendFailure: failure => failures.push(failure)};
    const sink = Stream.create();
    const source = makePusherDriver("test", {cluster: "mt1"}, onSendFailure)(sink);
    const subscription = source.select(valid.channelName, valid.eventName).subscribe({});
    const socket = Pusher.instances.at(-1);
    socket.connection.state = "connected";
    attachMockTransport(socket.connection);
    socket.channel(valid.channelName).subscribed = true;
    return {failures, sent, sink, source, subscription, channel: socket.channel(valid.channelName)};
}

test("a sink error preserves queued sends and active receive selectors", t => {
    const {failures, sent, sink, source, channel} = setupDriver(t.mock);
    t.after(() => source.dispose());
    const received = [];
    const errors = [];
    source.select(valid.channelName, valid.eventName).addListener({next: data => received.push(data)});
    source.selectSendErrors(valid.channelName).addListener({next: error => errors.push(error)});
    channel.subscribed = false;
    channel.subscriptionPending = true;

    sink.shamefullySendNext(valid);
    sink.shamefullySendError(new Error("Upstream failed"));
    assert.deepEqual(sent, []);

    channel.subscribed = true;
    channel.subscriptionPending = false;
    channel.emit("pusher:subscription_succeeded");
    channel.emit(valid.eventName, {text: "Reply"});
    assert.deepEqual(sent, [[valid.eventName, valid.data, valid.channelName]]);
    assert.deepEqual(received, [{text: "Reply"}]);
    assert.deepEqual(failures, []);
    assert.deepEqual(errors, []);
});

test("reports a queued trigger failure through the callback and source", ({mock}) => {
    const {failures, sent, sink, source, channel} = setupDriver(mock);
    const rejected = {...valid, eventName: "client-reject"};
    const errors = [];
    source.selectSendErrors(valid.channelName).addListener({next: error => errors.push(error)});
    channel.subscribed = false;
    channel.subscriptionPending = true;

    sink.shamefullySendNext(rejected);
    assert.deepEqual(sent, []);
    assert.deepEqual(failures, []);
    assert.deepEqual(errors, []);

    channel.subscribed = true;
    channel.subscriptionPending = false;
    channel.emit("pusher:subscription_succeeded");
    const failure = {payload: rejected, reason: "trigger-rejected"};
    assert.deepEqual(failures, [failure]);
    assert.deepEqual(errors, [failure]);
    assert.deepEqual(sent, [[rejected.eventName, rejected.data, rejected.channelName]]);
});

test("continues draining queued sends after the failure callback throws", ({mock}) => {
    const error = new Error("reporting failed");
    const onSendFailure = mock.fn(() => {
        throw error;
    });
    const report = mock.method(console, "error", () => {});
    const {sent, sink, channel} = setupDriver(mock, {onSendFailure});
    const rejected = {...valid, eventName: "client-reject"};
    channel.subscribed = false;
    channel.subscriptionPending = true;

    sink.shamefullySendNext(rejected);
    sink.shamefullySendNext(valid);
    assert.deepEqual(sent, []);

    channel.subscribed = true;
    channel.subscriptionPending = false;
    channel.emit("pusher:subscription_succeeded");

    assert.deepEqual(onSendFailure.mock.calls.map(call => call.arguments), [
        [{payload: rejected, reason: "trigger-rejected"}]
    ]);
    assert.deepEqual(report.mock.calls.map(call => call.arguments), [
        ["Pusher onSendFailure callback threw", error]
    ]);
    assert.deepEqual(sent, [
        [rejected.eventName, rejected.data, rejected.channelName],
        [valid.eventName, valid.data, valid.channelName]
    ]);
});

test("reports queued and later sends when a retained channel fails reauthorization", async t => {
    const {sink, source, subscription, channel, sent} = setupDriver(t.mock);
    t.after(() => source.dispose());
    const {channelName} = valid;
    const socket = Pusher.instances.at(-1);
    const errors = [];
    const cause = new Error("Reauthorization denied");
    const authorize = t.mock.method(socket.config, "channelAuthorizer", (_, callback) => callback(cause, null));
    const snapshots = [];
    source.selectSendErrors(channelName).addListener({next: error => {
        errors.push(error);
        source.connectionState().take(1).addListener({next: state => snapshots.push(state)});
    }});

    sink.shamefullySendNext(valid);
    subscription.unsubscribe();
    await delay(0);

    socket.connection.state = "connecting";
    socket.connection.emit("connecting");
    channel.disconnect();
    source.connectionState().addListener({
        next: state => {
            if (state === "connected") sink.shamefullySendNext(valid);
        }
    });
    socket.connection.state = "connected";
    socket.connection.emit("state_change", {previous: "connecting", current: "connected"});
    // Queue a send before Pusher reauthorizes the channel and the connected listener sends again.
    sink.shamefullySendNext(valid);
    assert.deepEqual(errors, []);
    socket.connection.emit("connected");
    assert.equal(authorize.mock.callCount(), 1);
    assert.equal(channel.subscriptionPending, false);
    assert.equal(errors.length, 2);
    assert.deepEqual(errors[0], {
        payload: valid,
        reason: "subscription-error",
        cause: {type: "AuthError", error: cause.message}
    });
    assert.deepEqual(snapshots, ["connected", "connected"]);
    assert.deepEqual(errors[1], errors[0]);
    assert.deepEqual(sent.filter(([event]) => event === valid.eventName), [
        [valid.eventName, valid.data, channelName]
    ]);
});

for (const scope of ["root", "isolated"]) {
    test(`contains throwing replay and live observers on a reused ${scope} send-error stream`, t => {
        const {sink, source} = setupDriver(t.mock);
        t.after(() => source.dispose());
        const report = t.mock.method(console, "error", () => {});
        const cause = new Error("observer failed");
        const selector = scope === "root" ? source : source.isolateSource(source, "team");
        const channelName = scope === "root" ? missing.channelName : "private-team.outbox";
        const send = data => sink.shamefullySendNext({...missing, channelName, data});
        const errors = selector.selectSendErrors(missing.channelName);
        const received = [];
        errors.addListener({});
        send(1);

        const subscription = errors.subscribe({next() { throw cause; }});
        assert.equal(report.mock.callCount(), 1);
        errors.addListener({next: ({payload}) => received.push(payload.data)});
        send(2);
        subscription.unsubscribe();
        send(3);

        assert.deepEqual(received, [1, 2, 3]);
        assert.deepEqual(report.mock.calls.map(call => call.arguments), [
            ["Pusher send error listener threw", cause],
            ["Pusher send error listener threw", cause]
        ]);
    });
}

for (const stream of ["a new stream", "the same stream", "the same isolated stream"]) {
    test(`defers the error and callback for a send that fails during replay on ${stream}`, t => {
        const notifications = [];
        const {sink, source} = setupDriver(t.mock, {
            onSendFailure: ({payload}) => notifications.push(`callback ${payload.data}`)
        });
        t.after(() => source.dispose());
        t.mock.timers.enable({apis: ["setTimeout"]});
        const isolated = stream === "the same isolated stream";
        const selector = isolated ? source.isolateSource(source, "team") : source;
        const channelName = isolated ? "private-team.outbox" : missing.channelName;
        const send = data => sink.shamefullySendNext({...missing, channelName, data});
        const errors = selector.selectSendErrors(missing.channelName);
        errors.addListener({});
        send(1);

        const replay = stream === "a new stream" ? selector.selectSendErrors(missing.channelName) : errors;
        replay.addListener({
            next: ({payload}) => {
                notifications.push(`error ${payload.data}`);
                if (payload.data === 1) send(2);
            }
        });

        assert.deepEqual(notifications, ["callback 1", "error 1"]);
        t.mock.timers.tick(0);
        assert.deepEqual(notifications, ["callback 1", "error 1", "error 2", "callback 2"]);
    });
}

for (const nested of [false, true]) {
    test(`guards only the source driver during ${nested ? "nested " : ""}isolated replay`, t => {
        const caller = setupDriver(t.mock);
        const owner = setupDriver(t.mock);
        t.after(() => caller.source.dispose());
        t.after(() => owner.source.dispose());
        t.mock.timers.enable({apis: ["setTimeout"]});
        const team = caller.source.isolateSource(owner.source, "team");
        const selector = nested ? caller.source.isolateSource(team, "chat") : team;
        const channelName = nested ? "private-team.chat.outbox" : "private-team.outbox";
        const send = data => owner.sink.shamefullySendNext({...missing, channelName, data});
        const errors = selector.selectSendErrors(missing.channelName);
        const received = [];
        errors.addListener({});
        send(1);

        errors.addListener({
            next: ({payload}) => {
                received.push(payload.data);
                if (payload.data !== 1) return;
                send(2);
                caller.sink.shamefullySendNext(missing);
            }
        });

        assert.deepEqual(received, [1]);
        assert.equal(owner.failures.length, 1);
        assert.deepEqual(caller.failures, [{payload: missing, reason: "channel-not-found"}]);
        t.mock.timers.tick(0);
        assert.deepEqual(received, [1, 2]);
        assert.deepEqual(owner.failures.map(({payload}) => payload.data), [1, 2]);
    });
}

test("snapshots a nested invalid event before the sink input is reused", t => {
    const rejected = {...valid, eventName: "message"};
    const input = {...rejected};
    const readName = t.mock.fn(() => rejected.eventName);
    Object.defineProperty(input, "eventName", {get: readName});
    const failures = [];
    const {sink, source} = setupDriver(t.mock, {
        onSendFailure: failure => {
            failures.push(failure);
            if (failures.length !== 1) return;
            sink.shamefullySendNext(input);
            Object.defineProperty(input, "eventName", {value: "client-ok"});
            input.channelName = "private-other";
            input.data = {};
        }
    });
    t.after(() => source.dispose());
    t.mock.timers.enable({apis: ["setTimeout"]});
    const lookup = t.mock.method(Pusher.instances.at(-1), "channel");

    sink.shamefullySendNext({...valid, eventName: "outer"});
    assert.equal(failures.length, 1);
    t.mock.timers.runAll();

    assert.equal(failures.length, 2);
    assert.deepEqual(failures[1], {payload: rejected, reason: "invalid-event-name"});
    assert.equal(failures[1].payload.data, rejected.data);
    assert.equal(readName.mock.callCount(), 1);
    assert.equal(lookup.mock.callCount(), 0);
});

test("defers nested invalid-event failures without looking up a channel", t => {
    const payloads = Array.from({length: 10_000}, (_, data) => ({...valid, eventName: "message", data}));
    const notifications = [];
    let depth = 0;
    let maxDepth = 0;
    const {sink, source, sent} = setupDriver(t.mock, {
        onSendFailure: failure => {
            depth++;
            maxDepth = Math.max(maxDepth, depth);
            notifications.push(failure);
            const next = payloads[notifications.length];
            if (failure.reason === "invalid-event-name" && next) sink.shamefullySendNext(next);
            depth--;
        }
    });
    t.after(() => source.dispose());
    const lookup = t.mock.method(Pusher.instances.at(-1), "channel");
    const errors = t.mock.fn();
    source.selectSendErrors(valid.channelName).addListener({next: errors});
    const flushes = [];
    t.mock.method(globalThis, "setTimeout", flush => flushes.push(flush));

    const expected = payloads.map(payload => ({payload, reason: "invalid-event-name"}));
    sink.shamefullySendNext(payloads[0]);
    assert.equal(maxDepth, 1);
    assert.deepEqual(notifications, expected.slice(0, 1));
    for (let count = 1; count < expected.length; count++) {
        assert.equal(flushes.length, 1);
        flushes.shift()();
        assert.equal(notifications.length, count + 1);
    }
    // The final timer resets the shared per-turn budget.
    assert.equal(flushes.length, 1);
    flushes.shift()();
    assert.equal(flushes.length, 0);
    assert.equal(maxDepth, 1);
    assert.deepEqual(notifications, expected);
    assert.equal(lookup.mock.callCount(), 0);
    assert.equal(errors.mock.callCount(), 0);
    assert.deepEqual(sent, []);

    sink.shamefullySendNext(valid);
    assert.deepEqual(sent, [[valid.eventName, valid.data, valid.channelName]]);
});

test("batches deferred send failures in order using the payload fields at send time", t => {
    const notifications = [];
    const first = {...missing, data: -1};
    const burst = Array.from({length: 999}, (_, data) => ({...missing, data}));
    const last = {...missing, data: burst.length};
    const fromCallback = {...missing, data: burst.length + 1};
    const {sink, source} = setupDriver(t.mock, {
        onSendFailure: failure => {
            notifications.push(failure);
            if (failure.payload.data === last.data) sink.shamefullySendNext(fromCallback);
        }
    });
    t.after(() => source.dispose());
    const unexpected = t.mock.fn();
    source.selectSendErrors(valid.channelName).addListener({next: unexpected});
    source.selectSendErrors(missing.channelName).addListener({
        next: error => {
            notifications.push(error);
            if (error.payload.data !== first.data) return;
            burst.forEach(payload => sink.shamefullySendNext({...payload}));
            const reused = {...last};
            sink.shamefullySendNext(reused);
            reused.channelName = valid.channelName;
        }
    });
    const flushes = [];
    const schedule = t.mock.method(globalThis, "setTimeout", flush => flushes.push(flush));

    sink.shamefullySendNext(first);
    assert.equal(notifications.length, 2);
    assert.equal(schedule.mock.callCount(), 1);
    flushes.shift()();
    assert.equal(notifications.length, 2 + 100 * 2);
    assert.equal(flushes.length, 1);

    while (notifications.length < (burst.length + 2) * 2) {
        assert.equal(flushes.length, 1);
        flushes.shift()();
    }
    assert.equal(notifications.length, (burst.length + 2) * 2);
    assert.equal(flushes.length, 1);
    flushes.shift()();
    // The final timer resets the shared per-turn budget.
    assert.equal(flushes.length, 1);
    flushes.shift()();
    assert.equal(flushes.length, 0);
    assert.equal(unexpected.mock.callCount(), 0);
    assert.deepEqual(notifications, [first, ...burst, last, fromCallback].flatMap(payload => [
        {payload, reason: "channel-not-registered"},
        {payload, reason: "channel-not-found"}
    ]));
});

test("bounds the deferred send-error backlog during sustained reentrant failures", t => {
    const {failures, sink, source} = setupDriver(t.mock);
    t.after(() => source.dispose());
    const capacity = 1000;
    const delivered = [];
    const flushes = [];
    let nextId = 0;
    const send = () => sink.shamefullySendNext({...missing, data: {id: nextId++}});
    source.selectSendErrors(missing.channelName).addListener({
        next: error => {
            delivered.push(error.payload.data.id);
            send();
            send();
        }
    });
    t.mock.method(globalThis, "setTimeout", flush => flushes.push(flush));

    send();
    assert.deepEqual(delivered, [0]);
    const retained = [1, 2];
    for (let turn = 0; turn < 30; turn++) {
        const batch = retained.slice(0, 100);
        const generatedStart = nextId;
        const deliveredStart = delivered.length;
        assert.equal(flushes.length, 1);
        flushes.shift()();
        assert.deepEqual(delivered.slice(deliveredStart), batch);
        batch.forEach((_, index) => {
            retained.shift();
            const id = generatedStart + index * 2;
            const available = capacity - retained.length;
            retained.push(...[id, id + 1].slice(0, available));
        });
        assert.equal(source.failures.queue.length, retained.length);
    }
    assert.equal(source.failures.queue.length, capacity);
    assert.deepEqual(failures.map(failure => failure.payload.data.id), delivered);

    source.dispose();
    assert.equal(source.failures.queue.length, 0);
});

test("cancels the scheduled send-error flush and releases deferred errors on disposal", t => {
    const {failures, sink, source} = setupDriver(t.mock);
    source.selectSendErrors(missing.channelName).addListener({
        next: () => sink.shamefullySendNext({...missing, data: {deferred: true}})
    });
    t.mock.timers.enable({apis: ["setTimeout"]});
    const cancel = t.mock.method(globalThis, "clearTimeout");

    sink.shamefullySendNext(missing);
    const timer = source.failures.timer;
    assert.notEqual(timer, undefined);
    assert.equal(source.failures.queue.length, 1);

    source.dispose();
    assert.ok(cancel.mock.calls.some(({arguments: [handle]}) => handle === timer));
    assert.equal(source.failures.timer, undefined);
    assert.equal(source.failures.queue.length, 0);
    t.mock.timers.runAll();
    assert.deepEqual(failures, [{payload: missing, reason: "channel-not-found"}]);
});

test("observes subscription results for a registered channel without a receive selector", t => {
    const {sink, source, sent} = setupDriver(t.mock);
    t.after(() => source.dispose());
    const socket = Pusher.instances.at(-1);
    socket.config.channelAuthorizer = (_, callback) => callback(null, {auth: "test"});
    const channel = socket.subscribe("private-outbound");
    const payload = {...valid, channelName: channel.name};

    sink.shamefullySendNext(payload);
    assert.deepEqual(sent, [["pusher:subscribe", {auth: "test", channel: channel.name, channel_data: undefined}]]);

    channel.handleEvent({event: "pusher_internal:subscription_succeeded", data: {}});
    assert.deepEqual(sent.at(-1), [payload.eventName, payload.data, channel.name]);
    source.releaseOutboundChannel(channel.name);
    assert.equal(socket.channel(channel.name), undefined);
});

async function releaseBeforeAcknowledgement(t) {
    const {sink, source, sent, channel, subscription} = setupDriver(t.mock);
    t.after(() => source.dispose());
    const socket = Pusher.instances.at(-1);
    channel.subscribed = false;
    channel.subscriptionPending = true;
    sink.shamefullySendNext(valid);
    subscription.unsubscribe();
    await delay(0);
    source.releaseOutboundChannel(channel.name);
    assert.equal(socket.channel(channel.name), channel);
    assert.deepEqual(sent, []);
    return {sink, sent, channel, socket};
}

test("releasing before acknowledgement sends the queued event once and unsubscribes", async t => {
    const {sent, channel, socket} = await releaseBeforeAcknowledgement(t);

    channel.handleEvent({event: "pusher_internal:subscription_succeeded", data: {}});

    assert.deepEqual(sent, [
        [valid.eventName, valid.data, channel.name],
        ["pusher:unsubscribe", {channel: channel.name}]
    ]);
    assert.equal(socket.channel(channel.name), undefined);
});

test("a send queued after release can retain the channel on acknowledgement", async t => {
    const {sink, sent, channel, socket} = await releaseBeforeAcknowledgement(t);
    const next = {...valid, data: {text: "Again"}};
    sink.shamefullySendNext(next);

    channel.handleEvent({event: "pusher_internal:subscription_succeeded", data: {}});

    assert.deepEqual(sent, [
        [valid.eventName, valid.data, channel.name],
        [next.eventName, next.data, channel.name]
    ]);
    assert.equal(socket.channel(channel.name), channel);
});

test("a rejected send queued after release does not renew retention", async t => {
    const {sink, sent, channel, socket} = await releaseBeforeAcknowledgement(t);
    sink.shamefullySendNext({...valid, eventName: "client-reject"});

    channel.handleEvent({event: "pusher_internal:subscription_succeeded", data: {}});

    assert.deepEqual(sent, [
        [valid.eventName, valid.data, channel.name],
        ["client-reject", valid.data, channel.name],
        ["pusher:unsubscribe", {channel: channel.name}]
    ]);
    assert.equal(socket.channel(channel.name), undefined);
});

function recordSerializedFrames(t, socket) {
    const frames = [];
    t.mock.method(socket, "send_event", (...args) => {
        frames.push(JSON.parse(JSON.stringify(args)));
        return true;
    });
    return frames;
}

for (const delivery of ["immediate", "queued"]) {
    test(`release during ${delivery} serialization unsubscribes after the client event`, async t => {
        const {sink, source, subscription, channel} = setupDriver(t.mock);
        t.after(() => source.dispose());
        const socket = Pusher.instances.at(-1);
        socket.config.channelAuthorizer = (_, callback) => callback(null, {auth: "test"});
        sink.shamefullySendNext(valid);
        subscription.unsubscribe();
        await delay(0);
        assert.equal(socket.channel(channel.name), channel);

        const frames = recordSerializedFrames(t, socket);
        if (delivery === "queued") {
            channel.subscribed = false;
            channel.subscriptionPending = true;
        }
        const data = {toJSON() {
            source.releaseOutboundChannel(channel.name);
            return valid.data;
        }};
        sink.shamefullySendNext({...valid, data});
        if (delivery === "queued") {
            assert.deepEqual(frames, []);
            channel.handleEvent({event: "pusher_internal:subscription_succeeded", data: {}});
        }

        assert.deepEqual(frames, [
            [valid.eventName, valid.data, channel.name],
            ["pusher:unsubscribe", {channel: channel.name}]
        ]);
        assert.equal(socket.channel(channel.name), undefined);
        assert.equal(source.channelState.outboundChannels.has(channel.name), false);

        const next = source.select(channel.name, valid.eventName).subscribe({});
        socket.channel(channel.name).handleEvent({event: "pusher_internal:subscription_succeeded", data: {}});
        next.unsubscribe();
        await delay(0);
        assert.equal(socket.channel(channel.name), undefined);
    });
}

test("a send made after release during serialization renews retention", async t => {
    const {sink, source, subscription, channel} = setupDriver(t.mock);
    t.after(() => source.dispose());
    const socket = Pusher.instances.at(-1);
    const frames = recordSerializedFrames(t, socket);
    const data = {toJSON() {
        source.releaseOutboundChannel(channel.name);
        sink.shamefullySendNext(valid);
        return {};
    }};
    sink.shamefullySendNext({...valid, data});
    assert.equal(source.channelState.outboundChannels.has(channel.name), false);
    subscription.unsubscribe();
    await delay(0);
    assert.deepEqual(frames, [
        [valid.eventName, {}, channel.name],
        [valid.eventName, valid.data, channel.name]
    ]);
    assert.equal(source.channelState.outboundChannels.has(channel.name), true);
    assert.equal(socket.channel(channel.name), channel);
});

["private-encrypted-room", "private-encrypted-cache-room"].forEach(channelName => {
    test(`reports Pusher's client event rejection on ${channelName}`, t => {
        const {failures, sent, sink, source} = setupDriver(t.mock);
        t.after(() => source.dispose());
        const socket = Pusher.instances.at(-1);
        socket.channels.add(channelName, socket).subscribed = true;
        const payload = {...valid, channelName};

        sink.shamefullySendNext(payload);

        assert.partialDeepStrictEqual(failures, [{payload, reason: "trigger-error"}]);
        assert.match(failures[0].error.message, /encrypted channels/);
        assert.equal(sent.some(([event]) => event === payload.eventName), false);
    });
});
