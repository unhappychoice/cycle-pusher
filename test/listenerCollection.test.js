const assert = require("node:assert/strict");
const {test} = require("node:test");
const {ListenerCollection} = require("../dist/listenerCollection");

test("snapshots are reused until membership changes", () => {
    const listeners = new ListenerCollection();
    const first = {next() {}};
    const second = {next() {}};
    listeners.add(first);
    const original = listeners.snapshot();

    listeners.add(first);
    assert.equal(listeners.delete(second), false);
    assert.strictEqual(listeners.snapshot(), original);

    listeners.add(second);
    const both = listeners.snapshot();
    assert.notStrictEqual(both, original);
    assert.deepEqual(both, [first, second]);
    assert.strictEqual(listeners.snapshot(), both);

    assert.equal(listeners.delete(first), true);
    assert.notStrictEqual(listeners.snapshot(), both);
    assert.deepEqual(listeners.snapshot(), [second]);
    listeners.clear();
    assert.equal(listeners.size, 0);
    const empty = listeners.snapshot();
    assert.deepEqual(empty, []);
    listeners.clear();
    assert.strictEqual(listeners.snapshot(), empty);
    assert.deepEqual(both, [first, second]);
});

test("nested dispatch sees membership changes while the outer dispatch keeps its recipients", () => {
    const listeners = new ListenerCollection();
    const deliveries = [];
    const dispatch = value => listeners.snapshot().forEach(listener => listener.next(value));
    const second = {next: value => deliveries.push(["second", value])};
    listeners.add({
        next(value) {
            deliveries.push(["first", value]);
            if (value === "outer") {
                listeners.delete(second);
                listeners.add({next: value => deliveries.push(["third", value])});
                dispatch("inner");
            }
        }
    });
    listeners.add(second);

    dispatch("outer");
    assert.deepEqual(deliveries, [
        ["first", "outer"],
        ["first", "inner"],
        ["third", "inner"],
        ["second", "outer"]
    ]);
});
