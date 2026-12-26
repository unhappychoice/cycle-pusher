const assert = require("node:assert/strict");
const {test} = require("node:test");
const Pusher = require("pusher-js");
const Stream = require("xstream").default;
const {makePusherDriver} = require("../dist");

[
    ["channelAuthorization", {channelAuthorization: {transport: "unsupported"}}],
    ["userAuthentication", {userAuthentication: {transport: "unsupported"}}],
    ["legacy authTransport", {authTransport: "unsupported"}]
].forEach(([name, options]) => {
    test(`rejects an unknown transport in ${name} before connecting or starting the sink`, t => {
        const connect = t.mock.method(Pusher.prototype, "connect", () => {});
        const start = t.mock.fn();
        const sink = Stream.create({start, stop() {}});
        const driver = makePusherDriver("test-key", {cluster: "test", ...options});

        assert.throws(() => driver(sink), /'unsupported' is not a recognized auth transport/);
        assert.equal(connect.mock.callCount(), 0);
        assert.equal(start.mock.callCount(), 0);
    });
});
