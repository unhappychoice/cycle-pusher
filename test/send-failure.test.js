const assert = require("node:assert/strict");
const {test} = require("node:test");
const Pusher = require("pusher-js");
const Stream = require("xstream").default;
const {makePusherDriver} = require("../dist");

const missing = {channelName: "private-outbox", eventName: "client-message", data: {}};
const valid = {channelName: "private-room", eventName: "client-message", data: {text: "Hello"}};

test("reports a send to a missing channel and processes the next payload", ({mock}) => {
    const {failures, sent, sink} = setupDriver(mock);

    sink.shamefullySendNext(null);
    sink.shamefullySendNext(missing);
    sink.shamefullySendNext(valid);

    assert.deepEqual(failures, [{payload: missing, reason: "channel-not-found"}]);
    assert.deepEqual(sent, [[valid.eventName, valid.data, valid.channelName]]);
});

test("continues after a missing channel when no callback is supplied", ({mock}) => {
    const {sent, sink} = setupDriver(mock, {observeFailures: false});

    sink.shamefullySendNext(missing);
    sink.shamefullySendNext(valid);

    assert.deepEqual(sent, [[valid.eventName, valid.data, valid.channelName]]);
});

test("reports Pusher trigger failures and processes later payloads", ({mock}) => {
    const {failures, sent, sink} = setupDriver(mock);
    const rejected = {...valid, eventName: "client-reject"};
    const invalid = {...valid, eventName: "message"};

    sink.shamefullySendNext(rejected);
    sink.shamefullySendNext(invalid);
    sink.shamefullySendNext(valid);

    assert.deepEqual(failures[0], {payload: rejected, reason: "trigger-rejected"});
    assert.equal(failures[1].payload, invalid);
    assert.equal(failures[1].reason, "trigger-error");
    assert.match(failures[1].error.message, /does not start with 'client-'/);
    assert.equal(failures.length, 2);
    assert.deepEqual(sent, [
        [rejected.eventName, rejected.data, rejected.channelName],
        [valid.eventName, valid.data, valid.channelName]
    ]);
});

function setupDriver(mock, {observeFailures = true} = {}) {
    const failures = [];
    const sent = [];
    mock.method(Pusher.prototype, "connect", () => {});
    mock.method(Pusher.prototype, "send_event", (...args) => {
        sent.push(args);
        return args[0] !== "client-reject";
    });

    const onSendFailure = observeFailures ? failure => failures.push(failure) : undefined;
    const sink = Stream.create();
    const source = makePusherDriver("test", {cluster: "mt1"}, onSendFailure)(sink);
    source.select(valid.channelName, valid.eventName);
    const socket = Pusher.instances.at(-1);
    socket.connection.state = "connected";
    socket.channel(valid.channelName).subscribed = true;
    return {failures, sent, sink, source, channel: socket.channel(valid.channelName)};
}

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
