const assert = require("node:assert/strict");
const {test} = require("node:test");
const {SendFailureScheduler} = require("../dist/sendFailureScheduler");

function setup(t, observe = () => {}) {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const delivered = [];
    const scheduler = new SendFailureScheduler(value => {
        delivered.push(value);
        observe(value);
    });
    return {scheduler, delivered};
}

test("bypasses queue storage for the first 100 failures and defers the next one", t => {
    const {scheduler, delivered} = setup(t);
    const push = t.mock.method(scheduler.queue, "push");
    const values = Array.from({length: 100}, (_, index) => index);
    values.forEach(value => assert.equal(scheduler.enqueue(value), true));
    assert.deepEqual(delivered, values);
    assert.equal(push.mock.callCount(), 0);

    assert.equal(scheduler.enqueue(100), true);
    assert.equal(push.mock.callCount(), 1);
    assert.deepEqual(delivered, values);
    t.mock.timers.tick(0);
    assert.deepEqual(delivered, [...values, 100]);
});

test("delivers queued failures in FIFO order after the outer batch finishes cleanup", t => {
    const {scheduler, delivered} = setup(t);
    scheduler.batch(() => {
        scheduler.enqueue(1);
        scheduler.batch(() => scheduler.enqueue(2));
        delivered.push("cleanup");
    });
    scheduler.enqueue(3);
    assert.deepEqual(delivered, ["cleanup", 1, 2, 3]);
});

test("keeps the oldest 1000 queued failures and accepts new failures as space opens", t => {
    const {scheduler, delivered} = setup(t);
    const values = Array.from({length: 1000}, (_, index) => index);
    scheduler.batch(() => {
        values.forEach(value => assert.equal(scheduler.enqueue(value), true));
        assert.equal(scheduler.enqueue("overflow"), false);
    });
    assert.deepEqual(delivered, values.slice(0, 100));
    assert.equal(scheduler.enqueue("last"), true);
    t.mock.timers.runAll();
    assert.deepEqual(delivered, [...values, "last"]);
});

test("shares the turn budget across partial batches and singles while immediate reports bypass it", t => {
    const {scheduler, delivered} = setup(t);
    const values = Array.from({length: 101}, (_, index) => index);
    const submit = batch => scheduler.batch(() => batch.forEach(value => scheduler.enqueue(value)));
    submit(values.slice(0, 60));
    submit(values.slice(60, 100));
    scheduler.enqueue(100);
    scheduler.report("immediate");
    assert.deepEqual(delivered, [...values.slice(0, 100), "immediate"]);
    t.mock.timers.tick(0);
    assert.deepEqual(delivered, [...values.slice(0, 100), "immediate", 100]);
});

test("defers reentrant reports and queued failures behind the current batch", t => {
    const {scheduler, delivered} = setup(t, value => {
        if (value === 1) {
            scheduler.report(3);
            scheduler.batch(() => scheduler.enqueue(4));
        }
    });
    scheduler.batch(() => {
        scheduler.enqueue(1);
        scheduler.enqueue(2);
    });
    scheduler.enqueue(5);
    assert.deepEqual(delivered, [1, 2]);
    t.mock.timers.tick(0);
    assert.deepEqual(delivered, [1, 2, 3, 4, 5]);
});

test("cancels deferred delivery and ignores further submissions after disposal", t => {
    const {scheduler, delivered} = setup(t);
    const cancel = t.mock.method(globalThis, "clearTimeout");
    scheduler.guard(() => scheduler.report(1));
    scheduler.dispose();
    assert.equal(cancel.mock.callCount(), 1);
    scheduler.report(2);
    assert.equal(scheduler.enqueue(3), false);
    t.mock.timers.runAll();
    assert.deepEqual(delivered, []);
});
