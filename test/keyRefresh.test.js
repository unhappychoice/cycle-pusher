const assert = require("node:assert/strict");
const {test} = require("node:test");
const {KeyRefresh} = require("../dist/keyRefresh");

function setup(t) {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const requests = [];
    const release = t.mock.fn();
    const authorize = (deliver, track) => {
        const cancel = t.mock.fn();
        const finish = track(cancel);
        requests.push({
            cancel,
            reply(shared_secret) {
                finish();
                deliver(null, {auth: "signature", shared_secret});
            },
        });
    };
    const refresh = new KeyRefresh("1.2", authorize, () => true, release);
    const received = [];
    const enqueue = id => refresh.enqueue((error, data) => {
        received.push([id, data.shared_secret]);
        delete data.shared_secret;
    });
    return {refresh, requests, release, received, enqueue};
}

test("one refresh admits only the first 256 waiters", t => {
    const {requests, received, enqueue, release} = setup(t);
    Array.from({length: 257}, (_, id) => id).forEach(enqueue);
    requests[0].reply("key");
    t.mock.timers.runAll();
    assert.equal(received.length, 256);
    assert.deepEqual(received.at(-1), [255, "key"]);
    assert.equal(requests.length, 1);
    assert.equal(release.mock.callCount(), 1);
});

test("a full queue immediately reuses freed slots in FIFO order for the next key", t => {
    const {refresh, requests, received, enqueue} = setup(t);
    const first = Array.from({length: 256}, (_, id) => [id, "first"]);
    const second = Array.from({length: 32}, (_, id) => [256 + id, "second"]);
    refresh.enqueue((error, data) => {
        received.push([0, data.shared_secret]);
        enqueue(256);
        enqueue("overflow during delivery");
    });
    first.slice(1).forEach(([id]) => enqueue(id));
    requests[0].reply("first");
    assert.deepEqual(received, first.slice(0, 32));
    second.slice(1).forEach(([id]) => enqueue(id));
    enqueue("overflow between batches");

    t.mock.timers.runAll();
    assert.deepEqual(received, first);
    requests[1].reply("second");
    assert.deepEqual(received, [...first, ...second]);
});

test("each FIFO batch delivers independent responses to at most 32 waiters", t => {
    const {requests, received, enqueue, release} = setup(t);
    const ids = Array.from({length: 65}, (_, id) => id);
    ids.forEach(enqueue);
    requests[0].reply("key");
    assert.deepEqual(received, ids.slice(0, 32).map(id => [id, "key"]));
    assert.equal(release.mock.callCount(), 0);
    t.mock.timers.runAll();
    assert.deepEqual(received, ids.map(id => [id, "key"]));
    assert.equal(release.mock.callCount(), 1);
});

test("cancellation between batches drops queued work without aborting a completed request", t => {
    const {refresh, requests, received, enqueue, release} = setup(t);
    const ids = Array.from({length: 256}, (_, id) => id);
    ids.forEach(enqueue);
    requests[0].reply("first");
    enqueue(256);
    refresh.cancel();
    t.mock.timers.runAll();
    assert.deepEqual(received, ids.slice(0, 32).map(id => [id, "first"]));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].cancel.mock.callCount(), 0);
    assert.equal(release.mock.callCount(), 1);
});

test("waiters added during delivery share a new request after the last batch", t => {
    const {refresh, requests, received, enqueue, release} = setup(t);
    refresh.enqueue(() => enqueue("during"));
    Array.from({length: 32}, (_, id) => id).forEach(enqueue);
    requests[0].reply("first");
    enqueue("between");
    assert.equal(requests.length, 1);
    t.mock.timers.runAll();
    assert.equal(requests.length, 2);
    assert.deepEqual(received.at(-1), [31, "first"]);
    requests[1].reply("second");
    assert.deepEqual(received.slice(32), [["during", "second"], ["between", "second"]]);
    assert.equal(release.mock.callCount(), 1);
});

test("cancellation aborts the outstanding request only once", t => {
    const {refresh, requests, enqueue, release} = setup(t);
    enqueue(0);
    refresh.cancel();
    refresh.cancel();
    assert.equal(requests[0].cancel.mock.callCount(), 1);
    assert.equal(release.mock.callCount(), 1);
});
