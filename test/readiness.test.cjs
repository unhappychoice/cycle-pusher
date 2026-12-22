const assert = require("node:assert/strict");
const {test} = require("node:test");
const {run} = require("@cycle/run");
const {webcrypto} = require("node:crypto");
const {readFileSync} = require("node:fs");
const {runInNewContext} = require("node:vm");
const Stream = require("xstream").default;

test("Disposal before and during Pusher readiness preserves the active client", async (t) => {
    const windowEvents = new Map();
    const window = {
        JSON, navigator: {}, crypto: webcrypto,
        addEventListener: (event, callback) => windowEvents.set(event, callback),
    };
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
    const {createPusherClient} = require("../dist/network");
    require.cache[pusherModule].exports = realPusher;

    const connect = t.mock.method(Pusher.prototype, "connect", () => {});
    const start = pusher => run(() => ({pusher: Stream.never()}), {pusher});
    const driver = makePusherDriver("test-key", {cluster: "test"});
    const network = Pusher.Runtime.getNetwork();
    const events = ["online", "offline"];
    const externalListener = t.mock.fn();
    events.forEach(event => network.bind(event, externalListener));
    const counts = () => events.map(event => network.callbacks.get(event)?.length ?? 0);
    const baseline = counts();

    await t.test("The client factory releases SDK resources before readiness", () => {
        const {socket, dispose} = createPusherClient("test-key", {cluster: "test"});
        socket.subscribe("room");
        assert.equal(socket.allChannels().length, 1);
        assert.deepEqual(counts(), baseline.map(count => count + 1));

        dispose();

        assert.equal(Pusher.instances.includes(socket), false);
        assert.equal(socket.connection.state, "disconnected");
        assert.equal(socket.allChannels().length, 0);
        assert.deepEqual(counts(), baseline);
    });

    const disposeEarly = start(driver);
    const earlyClient = Pusher.instances.at(-1);
    const disposeActive = start(driver);
    t.after(disposeActive);
    const activeClient = Pusher.instances.at(-1);
    const disposeDuringReadiness = start(driver);
    const clientDisposedDuringReadiness = Pusher.instances.at(-1);
    connect.mock.mockImplementation(function () {
        this.connection.state = "connecting";
        if (this === activeClient) disposeDuringReadiness();
    });
    disposeEarly();
    assert.equal(connect.mock.callCount(), 0);

    document.body = {};
    pending.shift()();

    assert.equal(Pusher.instances.includes(earlyClient), false);
    assert.deepEqual(connect.mock.calls.map(call => call.this), [activeClient, clientDisposedDuringReadiness]);
    await Promise.resolve();
    assert.deepEqual(Array.from(Pusher.instances), [activeClient]);
    assert.equal(clientDisposedDuringReadiness.connection.state, "disconnected");
    assert.equal(activeClient.connection.state, "connecting");

    const activeCounts = baseline.map(count => count + 1);
    assert.deepEqual(counts(), activeCounts);
    for (let i = 0; i < 3; i++) {
        const dispose = start(driver);
        assert.deepEqual(counts(), activeCounts.map(count => count + 1));
        dispose();
        assert.deepEqual(counts(), activeCounts);
        await Promise.resolve();
        assert.deepEqual(Array.from(Pusher.instances), [activeClient]);
    }

    const activeTimeline = t.mock.method(activeClient.timeline, "info", () => {});
    const disposedTimeline = t.mock.method(earlyClient.timeline, "info", () => {});
    t.mock.method(activeClient.connection, "retryIn", () => {});
    events.forEach(event => windowEvents.get(event)());
    assert.deepEqual(activeTimeline.mock.calls.map(call => call.arguments[0].netinfo), events);
    assert.equal(disposedTimeline.mock.callCount(), 0);
    assert.equal(externalListener.mock.callCount(), events.length);

    disposeActive();
    assert.deepEqual(counts(), baseline);

    await t.test("Disposing a driver preserves callbacks from a driver started in its options getter", t => {
        const bindings = () => events.map(event => Array.from(network.callbacks.get(event) ?? []));
        const original = bindings();
        let disposeInner;
        let innerBindings;
        const disposeOuter = start(makePusherDriver("outer-key", {
            get cluster() {
                if (!disposeInner) {
                    disposeInner = start(driver);
                    t.after(disposeInner);
                    innerBindings = bindings();
                }
                return "eu";
            },
        }));
        t.after(disposeOuter);

        assert.deepEqual(innerBindings.map(entries => entries.length), baseline.map(count => count + 1));
        assert.deepEqual(counts(), baseline.map(count => count + 2));
        disposeOuter();
        assert.deepEqual(bindings(), innerBindings);
        disposeInner();
        assert.deepEqual(bindings(), original);
    });
});
