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
    testInvalidConfiguration(`an unknown transport in ${name}`, "test-key", {cluster: "test", ...options},
        /'unsupported' is not a recognized auth transport/);
});

testInvalidConfiguration("a missing app key", undefined, {cluster: "test"},
    /You must pass your app key when you instantiate Pusher\./);
testInvalidConfiguration("a missing cluster", "test-key", {}, /Options object must provide a cluster/);

function testInvalidConfiguration(description, key, options, expectedError) {
    test(`rejects ${description} before connecting or starting the sink`, t => {
        const connect = t.mock.method(Pusher.prototype, "connect", () => {});
        const start = t.mock.fn();
        const sink = Stream.create({start, stop() {}});
        const driver = makePusherDriver(key, options);

        assert.throws(() => driver(sink), expectedError);
        assert.equal(connect.mock.callCount(), 0);
        assert.equal(start.mock.callCount(), 0);
    });
}
