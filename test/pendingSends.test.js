const assert = require("node:assert/strict");
const {test} = require("node:test");
const {PendingSends} = require("../dist/pendingSends");

for (const method of ["detach", "detachAll"]) {
    test(`${method} cancels the deadline before a channel name is reused`, t => {
        t.mock.timers.enable({apis: ["setTimeout"]});
        const clear = t.mock.method(globalThis, "clearTimeout");
        const pending = new PendingSends();
        const payload = {channelName: "private-chat", eventName: "client-message", data: {}};
        const expired = [];
        const arm = label => pending.armDeadline(payload.channelName, 100, () => {
            expired.push(label);
            pending.detach(payload.channelName);
        });

        pending.enqueue(payload);
        arm("original");
        t.mock.timers.tick(50);
        pending[method](payload.channelName);
        assert.equal(clear.mock.callCount(), 1);

        pending.enqueue(payload);
        arm("replacement");
        t.mock.timers.tick(50);
        assert.deepEqual(expired, []);
        assert.equal(pending.get(payload.channelName).length, 1);

        t.mock.timers.tick(50);
        assert.deepEqual(expired, ["replacement"]);
    });
}
