const assert = require("node:assert/strict");
const {test} = require("node:test");
const Pusher = require("pusher-js");
const Stream = require("xstream").default;
const {makePusherDriver} = require("../dist");

const missing = {channelName: "private-outbox", eventName: "client-message", data: {}};
const valid = {channelName: "private-room", eventName: "client-message", data: {text: "Hello"}};

test("reports a send to a missing channel and processes the next payload", ({mock}) => {
    const {failures, sent, sink} = setupDriver(mock);

    assert.equal(Pusher.instances.at(-1).channel(missing.channelName), undefined);
    sink.shamefullySendNext(null);
    sink.shamefullySendNext(missing);
    sink.shamefullySendNext(valid);

    assert.deepEqual(failures, [{payload: missing, reason: "channel-not-found"}]);
    assert.equal(Pusher.instances.at(-1).channel(missing.channelName), undefined);
    assert.deepEqual(sent, [[valid.eventName, valid.data, valid.channelName]]);
});

test("continues after an invalid event and a missing channel when no callback is supplied", ({mock}) => {
    const {sent, sink} = setupDriver(mock, {observeFailures: false});
    sink.shamefullySendNext({...valid, eventName: "message"});

    sink.shamefullySendNext(missing);
    sink.shamefullySendNext(valid);

    assert.deepEqual(sent, [[valid.eventName, valid.data, valid.channelName]]);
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

test("waits for private channel authorization and subscription before sending in order", ({mock}) => {
    let authorize;
    const {failures, sent, sink, source} = setupDriver(mock, {
        customHandler: (_, callback) => { authorize = callback; }
    });
    const pusher = Pusher.instances.at(-1);
    const bind = mock.method(Object.getPrototypeOf(pusher.channel(valid.channelName)), "bind_global");
    const payload = {...valid, channelName: missing.channelName};

    const later = {...payload, data: {text: "Second"}};
    pusher.connection.state = "connected";
    source.select(payload.channelName, "message");
    assert.equal(pusher.channel(payload.channelName), undefined);

    sink.shamefullySendNext(payload);
    const channel = pusher.channel(payload.channelName);
    sink.shamefullySendNext(later);
    assert.deepEqual(sent, []);

    authorize(null, {auth: "test:signature"});
    assert.deepEqual(sent, [["pusher:subscribe", {auth: "test:signature", channel: payload.channelName, channel_data: undefined}]]);
    sent.length = 0;
    channel.handleEvent({event: "pusher_internal:subscription_succeeded", data: {}});

    assert.equal(bind.mock.callCount(), 0);
    assert.deepEqual(failures, []);
    assert.deepEqual(sent, [
        [payload.eventName, payload.data, payload.channelName],
        [later.eventName, later.data, later.channelName]
    ]);
});

test("reports synchronous authorization failure and retries on the next send", ({mock}) => {
    let attempts = 0;
    const {failures, sent, sink, source} = setupDriver(mock, {
        customHandler: (_, callback) => {
            if (++attempts === 1) callback(new Error("Denied"), null);
            else callback(null, {auth: "test:signature"});
        }
    });
    const pusher = Pusher.instances.at(-1);
    pusher.connection.state = "connected";
    source.select(missing.channelName, "message");

    sink.shamefullySendNext(missing);
    const retry = {...missing, data: {text: "Retry"}};
    sink.shamefullySendNext(retry);
    assert.deepEqual(failures, [{
        payload: missing,
        reason: "trigger-error",
        error: {type: "AuthError", error: "Denied"}
    }]);
    assert.deepEqual(sent.map(([event]) => event), ["pusher:subscribe"]);

    pusher.channel(missing.channelName).handleEvent({event: "pusher_internal:subscription_succeeded", data: {}});
    assert.deepEqual(sent.slice(1), [[retry.eventName, retry.data, retry.channelName]]);
});

test("retries the subscription after the authorization handler throws", ({mock}) => {
    const error = new Error("Authorization handler failed");
    let attempts = 0;
    const {failures, sent, sink, source} = setupDriver(mock, {
        customHandler: (_, callback) => {
            if (++attempts === 1) throw error;
            callback(null, {auth: "test:signature"});
        }
    });
    const pusher = Pusher.instances.at(-1);
    pusher.connection.state = "connected";
    source.select(missing.channelName, "message");

    sink.shamefullySendNext(missing);
    assert.deepEqual(failures, [{payload: missing, reason: "trigger-error", error}]);
    assert.equal(failures[0].error, error);

    const retry = {...missing, data: {text: "Retry"}};
    sink.shamefullySendNext(retry);
    assert.equal(attempts, 2);
    assert.deepEqual(sent.map(([event]) => event), ["pusher:subscribe"]);

    pusher.channel(missing.channelName).handleEvent({event: "pusher_internal:subscription_succeeded", data: {}});
    assert.deepEqual(sent.slice(1), [[retry.eventName, retry.data, retry.channelName]]);
    assert.equal(failures.length, 1);
});

const triggerError = new Error("Pusher could not send the event");

function setupDriver(mock, {observeFailures = true, customHandler} = {}) {
    const failures = [];
    const sent = [];
    mock.method(Pusher.prototype, "connect", () => {});
    mock.method(Pusher.prototype, "send_event", (...args) => {
        sent.push(args);
        if (args[0] === "client-error") throw triggerError;
        return args[0] !== "client-reject";
    });

    const onSendFailure = observeFailures ? failure => failures.push(failure) : undefined;
    const sink = Stream.create();
    const options = {cluster: "mt1"};
    if (customHandler) options.channelAuthorization = {customHandler};
    const source = makePusherDriver("test", options, onSendFailure)(sink);
    source.select(valid.channelName, valid.eventName).addListener({});
    Pusher.instances.at(-1).channel(valid.channelName).subscribed = true;
    return {failures, sent, sink, source};
}
