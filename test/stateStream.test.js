const assert = require("node:assert/strict");
const {test} = require("node:test");
const {StateStream} = require("../dist/stateStream");

const createStream = () => new StateStream({_start() {}, _stop() {}}, "State listener failed");

test("single-listener notifications allocate no pending set or filtered listener array", t => {
    const stream = createStream();
    const values = [];
    stream.addListener({next: value => values.push(value)});

    stream._ils.filter = t.mock.fn(stream._ils.filter);
    const sets = t.mock.method(globalThis, "Set");
    for (let value = 0; value < 10_000; value++) stream._n(value);
    const allocations = sets.mock.callCount();
    sets.mock.restore();

    assert.equal(values.length, 10_000);
    assert.equal(allocations, 0);
    assert.equal(stream._ils.filter.mock.callCount(), 0);
});

test("nested updates stay in order as listeners leave and join during dispatch", () => {
    const stream = createStream();
    const events = [];
    const record = name => ({next: value => events.push([name, value])});
    const departing = record("departing");
    stream.addListener({
        next(value) {
            if (value === 1) {
                stream._n(2);
                stream.removeListener(departing);
                stream.addListener(record("late"));
                stream._n(3);
            }
            if (value === 2) stream._n(4);
        }
    });
    stream.addListener(record("shared"));
    stream.addListener(departing);

    stream._n(1);

    assert.deepEqual(events, [
        ["late", 2],
        ["shared", 1],
        ["departing", 1],
        ["shared", 2],
        ["shared", 3],
        ["late", 3],
        ["shared", 4],
        ["late", 4]
    ]);
});

test("disposal cancels the remaining listeners even without queued updates", () => {
    const stream = createStream();
    const events = [];
    stream.addListener({next: () => stream._c()});
    stream.addListener({next: value => events.push(value), complete: () => events.push("complete")});

    stream._n(1);

    assert.deepEqual(events, ["complete"]);
});
