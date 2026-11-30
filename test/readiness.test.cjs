const assert = require("node:assert/strict");
const {test} = require("node:test");
const {run} = require("@cycle/run");
const {webcrypto} = require("node:crypto");
const {readFileSync} = require("node:fs");
const {runInNewContext} = require("node:vm");
const Stream = require("xstream").default;

test("Pusher readiness connects only the Cycle app that is still running", (t) => {
    const window = {JSON, navigator: {}, crypto: webcrypto};
    const document = {body: null, location: {protocol: "https:"}};
    const pending = [];
    const bundle = require.resolve("pusher-js/dist/web/pusher.js");
    runInNewContext(readFileSync(bundle, "utf8"), {
        window, self: window, document, setTimeout: callback => pending.push(callback),
    });
    const Pusher = window.Pusher;
    const pusherModule = require.resolve("pusher-js");
    const realPusher = require(pusherModule);
    require.cache[pusherModule].exports = Pusher;
    const {makePusherDriver} = require("../dist");
    require.cache[pusherModule].exports = realPusher;

    const connect = t.mock.method(Pusher.prototype, "connect", () => {});
    const start = pusher => run(() => ({pusher: Stream.never()}), {pusher});
    const driver = makePusherDriver("test-key", {cluster: "test"});

    const disposeEarly = start(driver);
    const earlyClient = Pusher.instances.at(-1);
    const disposeActive = start(driver);
    t.after(disposeActive);
    const activeClient = Pusher.instances.at(-1);
    disposeEarly();
    assert.equal(connect.mock.callCount(), 0);

    document.body = {};
    pending.shift()();

    assert.equal(connect.mock.callCount(), 1);
    assert.equal(connect.mock.calls[0].this, activeClient);
    assert.equal(Pusher.instances.includes(earlyClient), false);
});
