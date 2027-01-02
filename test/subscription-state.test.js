const assert = require("node:assert/strict");
const {mock, test} = require("node:test");
const {setTimeout: delay} = require("node:timers/promises");
const Pusher = require("pusher-js");
const {MainPusherSource} = require("../dist/MainPusherSource");
const attachMockTransport = require("./mock-transport.cjs");

const joining = {status: "joining"};
const ready = {status: "ready"};

function setup(t, options) {
    t.mock.method(Pusher.prototype, "connect", () => {});
    const pusher = new Pusher("test-key", {cluster: "test", ...options});
    const source = new MainPusherSource(pusher);
    t.after(() => source.dispose());
    t.mock.method(pusher, "send_event", () => true);
    return {pusher, source};
}

function confirm(pusher, channel) {
    pusher.connection.emit("message", {
        channel,
        event: "pusher_internal:subscription_succeeded",
        data: {}
    });
}

function observe(stream) {
    const values = [];
    const complete = mock.fn();
    const subscription = stream.subscribe({next: value => values.push(value), complete});
    return {values, complete, subscription};
}

test("event-only channels track subscription changes without dispatching state", t => {
    const {pusher, source} = setup(t);
    pusher.connection.updateState("connected", {socket_id: "123.456"});
    observe(source.select("room", "message"));
    const dispatch = t.mock.method(source, "dispatch");
    const snapshot = t.mock.method(source.channelState.receivers.get("room").subscriptionListeners, "snapshot");

    confirm(pusher, "room");
    pusher.connection.updateState("connecting");
    pusher.connection.updateState("connected", {socket_id: "789.012"});
    confirm(pusher, "room");

    assert.equal(dispatch.mock.callCount(), 0);
    assert.equal(snapshot.mock.callCount(), 0);
    assert.deepEqual(observe(source.selectSubscriptionState("room")).values, [ready]);
});

test("a state listener added from a subscription success callback immediately receives ready", t => {
    const {pusher, source} = setup(t);
    let snapshots;
    let atReturn;
    source.select("room", "pusher:subscription_succeeded").addListener({
        next: () => {
            snapshots = observe(source.selectSubscriptionState("room")).values;
            atReturn = snapshots.slice();
        }
    });

    confirm(pusher, "room");

    assert.deepEqual(atReturn, [ready]);
    assert.deepEqual(snapshots, [ready]);
});

test("a reconnect from a subscription success callback holds queued sends until the next acknowledgement", t => {
    const authorize = (_, callback) => callback(null, {auth: "test:signature"});
    const {pusher, source} = setup(t, {channelAuthorization: {customHandler: authorize}});
    const {connection} = pusher;
    const channelName = "private-room";
    const payload = {channelName, eventName: "client-message", data: {text: "queued"}};
    const sent = () => pusher.send_event.mock.calls
        .map(call => call.arguments)
        .filter(([eventName]) => eventName === payload.eventName);
    attachMockTransport(connection);
    connection.updateState("connected", {socket_id: "123.456"});
    const state = observe(source.selectSubscriptionState(channelName));
    source.select(channelName, "pusher:subscription_succeeded").take(1).addListener({
        next: () => {
            connection.updateState("connecting");
            attachMockTransport(connection);
            connection.updateState("connected", {socket_id: "789.012"});
        }
    });
    source.send(payload);

    confirm(pusher, channelName);
    assert.deepEqual(state.values, [joining, joining]);
    assert.deepEqual(sent(), []);

    confirm(pusher, channelName);
    assert.deepEqual(state.values, [joining, joining, ready]);
    assert.deepEqual(sent(), [[payload.eventName, payload.data, channelName]]);
});

test("late listeners receive the current channel state and reconnect independently", t => {
    const {pusher, source} = setup(t);
    const connection = pusher.connection;
    connection.updateState("connected", {socket_id: "123.456"});
    const room = source.selectSubscriptionState("room");
    const first = observe(room);
    const other = observe(source.selectSubscriptionState("other"));
    assert.deepEqual(first.values, [joining]);
    confirm(pusher, "room");

    const sameSelector = observe(room);
    const late = observe(source.selectSubscriptionState("room"));
    assert.deepEqual(sameSelector.values, [ready]);
    assert.deepEqual(late.values, [ready]);

    connection.updateState("connecting");
    connection.updateState("disconnected");
    connection.updateState("connected", {socket_id: "789.012"});
    assert.deepEqual(first.values, [joining, ready, joining]);
    assert.deepEqual(other.values, [joining]);
    confirm(pusher, "other");
    assert.deepEqual(other.values, [joining, ready]);
    assert.deepEqual(late.values, [ready, joining]);
    confirm(pusher, "room");
    assert.deepEqual(first.values, [joining, ready, joining, ready]);
    assert.deepEqual(late.values, [ready, joining, ready]);

    source.dispose();
    [first, late, other, sameSelector].forEach(({complete}) => assert.equal(complete.mock.callCount(), 1));
    assert.equal(observe(room).complete.mock.callCount(), 1);
});

test("a listener re-added after its state stream stops immediately receives ready", async t => {
    const {pusher, source} = setup(t);
    const name = "room";
    const stream = source.selectSubscriptionState(name);
    const keeper = observe(source.selectSubscriptionState(name));
    const first = observe(stream);
    confirm(pusher, name);
    assert.deepEqual(keeper.values, [joining, ready]);

    const values = [];
    const listener = {next: state => values.push(state)};
    stream.addListener(listener);
    stream.removeListener(listener);
    first.subscription.unsubscribe();
    assert.deepEqual(values, [ready]);
    await delay(0);
    assert.ok(pusher.channel(name));

    stream.addListener(listener);
    assert.deepEqual(values, [ready, ready]);
});

test("a reset updates every channel before notifying any state listener", t => {
    const {pusher, source} = setup(t);
    const connection = pusher.connection;
    connection.updateState("connected", {socket_id: "123.456"});
    const room = source.selectSubscriptionState("room");
    observe(room);
    observe(source.select("events", "message"));
    const other = observe(source.selectSubscriptionState("other"));
    confirm(pusher, "room");
    confirm(pusher, "events");
    confirm(pusher, "other");
    assert.deepEqual(other.values, [joining, ready]);

    let late;
    let events;
    let replay;
    room.addListener({
        next: state => {
            if (state.status !== "joining") return;
            events = observe(source.selectSubscriptionState("events"));
            late = observe(source.selectSubscriptionState("other"));
            replay = late.values.slice();
        }
    });
    connection.updateState("connecting");

    assert.deepEqual(replay, [joining]);
    assert.deepEqual(events.values, [joining]);
    assert.deepEqual(late.values, [joining]);
    assert.deepEqual(other.values, [joining, ready, joining]);
    assert.ok(Object.isFrozen(other.values.at(-1)));
});

test("a reset skips a pending joining notification if another listener confirms that channel", t => {
    const {pusher, source} = setup(t);
    pusher.connection.updateState("connected", {socket_id: "123.456"});
    const room = source.selectSubscriptionState("room");
    observe(room);
    const other = observe(source.selectSubscriptionState("other"));
    confirm(pusher, "room");
    confirm(pusher, "other");
    room.addListener({
        next: state => {
            if (state.status === "joining") confirm(pusher, "other");
        }
    });

    pusher.connection.updateState("connecting");

    assert.deepEqual(other.values, [joining, ready, ready]);
});

test("authorization denial without a send fails the subscription but emits no send error", t => {
    const authorize = (_, callback) => callback(new Error("Denied"), null);
    const {pusher, source} = setup(t, {channelAuthorization: {customHandler: authorize}});
    const name = "private-room";
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    const sendErrors = observe(source.selectSendErrors(name));

    const state = observe(source.selectSubscriptionState(name));

    assert.deepEqual(state.values, [joining, {status: "failed", cause: {type: "AuthError", error: "Denied"}}]);
    assert.deepEqual(sendErrors.values, []);
});

test("authorization failure is replayed with its original cause and a receive selector can retry", t => {
    const authorize = t.mock.fn((_, callback) => callback(new Error("Denied"), null));
    const {pusher, source} = setup(t, {channelAuthorization: {customHandler: authorize}});
    const name = "private-room";
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    const errors = [];
    const first = observe(source.selectSubscriptionState(name));
    source.select(name, "pusher:subscription_error").addListener({next: error => errors.push(error)});

    const failed = {status: "failed", cause: {type: "AuthError", error: "Denied"}};
    assert.deepEqual(first.values, [joining, failed]);
    assert.equal(first.values[1].cause, errors[0]);
    const late = observe(source.selectSubscriptionState(name));
    assert.deepEqual(late.values, [failed]);
    assert.equal(authorize.mock.callCount(), 1);

    authorize.mock.mockImplementation((_, callback) => callback(null, {auth: "test:signature"}));
    source.select(name, "message").addListener({});
    confirm(pusher, name);
    assert.deepEqual(late.values, [failed, joining, ready]);
});

function retryFromFailedState(t) {
    let attempts = 0;
    const authorize = (_, callback) => callback(new Error(`Denied ${++attempts}`), null);
    const {pusher, source} = setup(t, {channelAuthorization: {customHandler: authorize}});
    const name = "private-room";
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    const stream = source.selectSubscriptionState(name);
    const states = [];
    const finished = Promise.withResolvers();
    const total = 1001;
    let peakRetained = 0;

    stream.addListener({
        next: state => {
            states.push(state.cause?.error ?? state.status);
            peakRetained = Math.max(peakRetained, stream.pending?.size ?? 0);
            if (state.status !== "failed") return;
            if (attempts < total) source.select(name, "message").addListener({});
            else finished.resolve(peakRetained);
        }
    });

    return {source, stream, states, total, finished: finished.promise};
}

test("state retries yield to timers and release transitions in order", {timeout: 5000}, async t => {
    const timer = delay(0);
    const {stream, states, total, finished} = retryFromFailedState(t);
    assert.deepEqual(states.slice(0, 2), ["joining", "Denied 1"]);
    await timer;
    assert.ok(states.length < total * 2);
    const late = observe(stream);
    const current = late.values[0];
    assert.equal(current.status, "failed");

    assert.ok((await finished) <= 1);
    const expected = Array.from({length: total}, (_, index) => ["joining", `Denied ${index + 1}`]).flat();
    assert.deepEqual(states, expected);
    const replayed = late.values.map(state => state.cause?.error ?? state.status);
    assert.deepEqual(replayed, expected.slice(expected.indexOf(current.cause.error)));
});

test("disposing cancels deferred subscription states", async t => {
    const {source, stream, states} = retryFromFailedState(t);
    const before = states.length;
    const queue = stream.pending;
    assert.ok(queue.size > 0);
    source.dispose();
    assert.equal(queue.size, 0);
    await delay(0);
    assert.equal(states.length, before);
});

test("replay records for authorization failures are released on removal or retry", t => {
    const authorize = t.mock.fn((_, callback) => callback(new Error("Denied"), null));
    const {pusher, source} = setup(t, {channelAuthorization: {customHandler: authorize}});
    const name = "private-room";
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    const stream = source.selectSubscriptionState(name);
    stream.addListener({});

    const listen = error => {
        const listener = {next: state => { listener.current = state; }};
        stream.addListener(listener);
        assert.deepEqual(listener.current, {status: "failed", cause: {type: "AuthError", error}});
        return listener;
    };
    const detach = error => {
        const listener = listen(error);
        stream.removeListener(listener);
        delete listener.current;
        assert.equal(stream.replayed.has(listener), false);
        return listener;
    };
    const first = listen("Denied");
    const detachedFirst = detach("Denied");
    authorize.mock.mockImplementation((_, callback) => callback(new Error("Expired"), null));
    source.select(name, "message").addListener({});
    const second = listen("Expired");
    const detachedSecond = detach("Expired");

    authorize.mock.mockImplementation((_, callback) => callback(null, {auth: "test:signature"}));
    source.select(name, "message").addListener({});
    confirm(pusher, name);

    for (const listener of [first, second]) {
        assert.deepEqual(listener.current, ready);
        assert.equal(stream.replayed.has(listener), false);
    }
    for (const listener of [detachedFirst, detachedSecond]) {
        assert.equal(listener.current, undefined);
        assert.equal(stream.replayed.has(listener), false);
    }
});

test("a scoped state listener retains the shared channel until its last selector stops", async t => {
    const {pusher, source} = setup(t);
    const scoped = source.isolateSource(source, "outer");
    const nested = scoped.isolateSource(scoped, "inner");
    const stream = nested.selectSubscriptionState("private-cache-room");
    const name = "private-cache-outer.inner.room";
    const receive = source.select(name, "message").subscribe({});
    confirm(pusher, name);
    const state = observe(stream);
    assert.deepEqual(state.values, [ready]);

    receive.unsubscribe();
    await delay(0);
    assert.ok(pusher.channel(name));
    state.subscription.unsubscribe();
    await delay(0);
    assert.equal(pusher.channel(name), undefined);
    assert.deepEqual(observe(stream).values, [joining]);
});

test("a state selector reports a synchronous subscription throw as a failed snapshot", t => {
    const {pusher, source} = setup(t);
    const cause = new Error("Subscription failed");
    t.mock.method(pusher, "subscribe", () => { throw cause; });
    assert.deepEqual(observe(source.selectSubscriptionState("room")).values, [
        joining, {status: "failed", cause}
    ]);
});

test("a channel construction error reaches the state selector error handler", t => {
    const {pusher, source} = setup(t);
    const cause = new Error("Channel creation failed");
    t.mock.method(pusher.channels, "add", () => { throw cause; });
    const error = t.mock.fn();
    source.selectSubscriptionState("room").addListener({error});
    assert.deepEqual(error.mock.calls.map(call => call.arguments), [[cause]]);
});

test("a reset during a ready notification prevents replay of the superseded snapshot", t => {
    const {pusher, source} = setup(t);
    const name = "room";
    const {connection} = pusher;
    connection.updateState("connected", {socket_id: "123.456"});
    source.selectSubscriptionState(name).addListener({
        next: state => {
            if (state.status === "ready") connection.updateState("connecting");
        }
    });
    const stream = source.selectSubscriptionState(name);
    const later = observe(stream);
    confirm(pusher, name);
    assert.deepEqual(later.values, [joining, joining]);
    assert.deepEqual(observe(stream).values, [joining]);
});

test("listeners sharing a state stream receive a reentrant reset in order", t => {
    const {pusher, source} = setup(t);
    const {connection} = pusher;
    connection.updateState("connected", {socket_id: "123.456"});
    const stream = source.selectSubscriptionState("room");
    const first = [];
    stream.addListener({
        next: state => {
            first.push(state);
            if (state.status === "ready") connection.updateState("connecting");
        }
    });
    const later = observe(stream);

    confirm(pusher, "room");

    assert.deepEqual(first, [joining, ready, joining]);
    assert.deepEqual(later.values, [joining, ready, joining]);
    assert.deepEqual(observe(stream).values, [joining]);
});

test("disposal during a state notification completes the remaining listeners without emitting again", t => {
    const {pusher, source} = setup(t);
    const {connection} = pusher;
    connection.updateState("connected", {socket_id: "123.456"});
    const stream = source.selectSubscriptionState("room");
    stream.addListener({
        next: state => {
            if (state.status !== "ready") return;
            connection.updateState("connecting");
            source.dispose();
        }
    });
    const notifications = [];
    stream.addListener({
        next: state => notifications.push(state.status),
        complete: () => notifications.push("complete")
    });

    confirm(pusher, "room");

    assert.deepEqual(notifications, ["joining", "complete"]);
});

test("a throwing debug listener does not interrupt subscription state delivery or completion", t => {
    const {pusher, source} = setup(t);
    const stream = source.selectSubscriptionState("room");
    const log = t.mock.method(console, "error", () => {});
    const failure = new Error("Debug listener failed");
    const complete = t.mock.fn();
    const states = [];
    stream.setDebugListener({
        next: state => {
            states.push(state);
            if (state.status === "ready") throw failure;
        },
        complete
    });
    const listener = observe(stream);

    confirm(pusher, "room");
    source.dispose();

    assert.deepEqual(states, [joining, ready]);
    assert.deepEqual(listener.values, [joining, ready]);
    assert.deepEqual(log.mock.calls.map(call => call.arguments), [["Pusher receive selector threw", failure]]);
    assert.equal(complete.mock.callCount(), 1);
    assert.equal(listener.complete.mock.callCount(), 1);
});

test("disposal releases replay records for active listeners", t => {
    const {source} = setup(t);
    const stream = source.selectSubscriptionState("room");
    stream.addListener({});
    const late = {};
    stream.addListener(late);
    assert.equal(stream.replayed.has(late), true);

    source.dispose();
    assert.equal(stream.replayed.has(late), false);
});

test("disposal completes later listeners on a shared state stream when a callback throws", t => {
    const {source} = setup(t);
    const stream = source.selectSubscriptionState("room");
    const failure = new Error("Completion callback failed");
    stream.addListener({
        complete: () => {
            throw failure;
        }
    });
    const later = observe(stream);

    assert.throws(() => source.dispose(), error => error === failure);
    assert.equal(later.complete.mock.callCount(), 1);
});

test("disposal completes a state selector after a same-turn unsubscribe", t => {
    const {source} = setup(t);
    const stream = source.selectSubscriptionState("room");
    observe(stream).subscription.unsubscribe();
    source.dispose();
    const late = observe(stream);
    assert.deepEqual(late.values, []);
    assert.equal(late.complete.mock.callCount(), 1);
});

test("disposing during a retry state notification prevents authorization", t => {
    const authorize = t.mock.fn((_, callback) => callback(new Error("Denied"), null));
    const {pusher, source} = setup(t, {channelAuthorization: {customHandler: authorize}});
    const name = "private-room";
    attachMockTransport(pusher.connection);
    pusher.connection.updateState("connected", {socket_id: "123.456"});
    const stream = source.selectSubscriptionState(name);
    const initial = observe(stream);
    stream.addListener({
        next: state => {
            if (state.status === "joining") source.dispose();
        }
    });

    source.select(name, "message").addListener({});

    assert.equal(authorize.mock.callCount(), 1);
    assert.equal(initial.complete.mock.callCount(), 1);
    assert.equal(pusher.channel(name), undefined);
});

test("a listener added during a reentrant reset receives the current state", t => {
    const {pusher, source} = setup(t);
    const {connection} = pusher;
    connection.updateState("connected", {socket_id: "123.456"});
    const stream = source.selectSubscriptionState("room");
    const late = [];
    let atReturn;
    stream.addListener({
        next: state => {
            if (state.status !== "ready") return;
            connection.updateState("connecting");
            stream.addListener({next: update => late.push(update)});
            atReturn = late.slice();
        }
    });

    const existing = observe(stream);
    confirm(pusher, "room");

    assert.deepEqual(atReturn, [joining]);
    assert.deepEqual(late, [joining]);
    assert.deepEqual(existing.values, [joining, ready, joining]);
});

test("unsubscribing during a queued reset does not repeat the replayed state", t => {
    const {pusher, source} = setup(t);
    pusher.connection.updateState("connected", {socket_id: "123.456"});
    const stream = source.selectSubscriptionState("room");
    let late;
    stream.addListener({
        next: state => {
            if (state.status === "ready") {
                pusher.connection.updateState("connecting");
                late = observe(stream);
            } else {
                late?.subscription.unsubscribe();
            }
        }
    });

    confirm(pusher, "room");

    assert.deepEqual(late.values, [joining]);
});

test("an observer throwing after a reset does not interrupt queued state delivery", t => {
    const {pusher, source} = setup(t);
    const {connection} = pusher;
    const log = t.mock.method(console, "error", () => {});
    const error = new Error("Observer failed");
    connection.updateState("connected", {socket_id: "123.456"});
    const stream = source.selectSubscriptionState("room");
    stream.addListener({
        next: state => {
            if (state.status !== "ready") return;
            connection.updateState("connecting");
            throw error;
        }
    });
    const existing = observe(stream);

    confirm(pusher, "room");

    assert.deepEqual(existing.values, [joining, ready, joining]);
    assert.deepEqual(observe(stream).values, [joining]);
    assert.deepEqual(log.mock.calls.map(call => call.arguments), [["Pusher receive selector threw", error]]);
});

test("a throwing late listener receives an unsubscribe handle and releases the channel", async t => {
    const {pusher, source} = setup(t);
    const log = t.mock.method(console, "error", () => {});
    const error = new Error("Replay failed");
    const stream = source.selectSubscriptionState("room");
    const first = observe(stream);
    confirm(pusher, "room");

    const late = stream.subscribe({next: () => { throw error; }});
    assert.deepEqual(log.mock.calls.map(call => call.arguments), [["Pusher receive selector threw", error]]);
    first.subscription.unsubscribe();
    late.unsubscribe();
    await delay(0);

    assert.equal(pusher.channel("room"), undefined);
});
