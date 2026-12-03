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

test("sends to a channel selected without receive listeners", ({mock}) => {
    const {failures, sent, sink, source} = setupDriver(mock);
    const pusher = Pusher.instances.at(-1);
    const bind = mock.method(Object.getPrototypeOf(pusher.channel(valid.channelName)), "bind_global");
    const payload = {...valid, channelName: missing.channelName};

    source.select(payload.channelName, "message");
    assert.equal(pusher.channel(payload.channelName), undefined);

    sink.shamefullySendNext(payload);
    const channel = pusher.channel(payload.channelName);
    assert.ok(channel);
    assert.equal(bind.mock.callCount(), 0);
    assert.deepEqual(failures, []);
    assert.deepEqual(sent, [[payload.eventName, payload.data, payload.channelName]]);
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
    source.select(valid.channelName, valid.eventName).addListener({});
    Pusher.instances.at(-1).channel(valid.channelName).subscribed = true;
    return {failures, sent, sink, source};
}
