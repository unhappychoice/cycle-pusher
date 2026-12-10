const assert = require("node:assert/strict");
const {test} = require("node:test");
const Stream = require("xstream").default;

test("removes browser JSONP authorization artifacts and allows another request", async (t) => {
    const scripts = [];
    const head = {
        insertBefore(script) {
            scripts.unshift(script);
        }
    };
    globalThis.window = {JSON, crypto: globalThis.crypto};
    globalThis.self = window;
    globalThis.document = {
        body: {},
        head,
        documentElement: head,
        location: {protocol: "https:"},
        getElementsByTagName: () => [head],
        createElement: () => ({
            remove() {
                const index = scripts.indexOf(this);
                if (index >= 0) scripts.splice(index, 1);
            }
        })
    };
    t.after(() => {
        delete globalThis.window;
        delete globalThis.self;
        delete globalThis.document;
    });
    const Pusher = require("pusher-js/dist/web/pusher.js");
    t.mock.module("pusher-js", {defaultExport: Pusher});
    t.mock.method(Pusher.prototype, "connect", () => {});
    const send = t.mock.method(Pusher.prototype, "send_event", () => true);
    const {makePusherDriver} = require("../dist");

    for (const option of ["params", "paramsProvider"]) {
        for (const key of ["socket_id", "channel_name", "callback"]) {
            await t.test(`rejects JSONP ${option}: ${key}`, (t) => {
                const insert = t.mock.method(head, "insertBefore", assert.fail);
                const params = {[key]: "custom value"};
                const source = makePusherDriver("test-key", {
                    cluster: "eu",
                    channelAuthorization: {transport: "jsonp", [option]: option === "params" ? params : () => params},
                })(Stream.never());
                t.after(() => source.dispose());
                const {connection} = Pusher.instances.at(-1);
                connection.state = "connected";
                connection.socket_id = "1.2";
                const errors = [];
                source.select("private-room", "pusher:subscription_error")
                    .addListener({next: error => errors.push(error)});

                assert.equal(insert.mock.callCount(), 0);
                assert.deepEqual(Object.keys(window.Pusher.auth_callbacks), []);
                assert.deepEqual(errors, [{type: "AuthError", error: `Reserved channel authorization parameter: ${key}`}]);
            });
        }
    }

    for (const outcome of ["success", "error", "missing callback", "timeout", "disposal", "insertion failure"]) {
        await t.test(outcome, (t) => {
            t.mock.timers.enable({apis: ["setTimeout"]});
            const params = {marker: "test marker & token"};
            const tenant = outcome === "success" || outcome === "error" ? "blue" : null;
            const fragment = outcome === "error" ? "#details?tab=auth" : "";
            const endpoint = `/auth${tenant ? `?tenant=${tenant}` : ""}${fragment}`;
            const options = outcome === "disposal"
                ? {authTransport: "jsonp", authEndpoint: "/auth", auth: {params}}
                : {channelAuthorization: {transport: "jsonp", endpoint, params, paramsProvider: () => ({dynamic: "value"})}};
            const driver = makePusherDriver("test-key", {cluster: "eu", ...options});
            const start = () => {
                const source = driver(Stream.never());
                t.after(() => source.dispose());
                const {connection} = Pusher.instances.at(-1);
                connection.state = "connected";
                connection.socket_id = "1.2";
                return source;
            };
            const request = (source, channel) => {
                source.select(channel, "message").addListener({next: assert.fail});
                assert.equal(scripts.length, 1);
                const script = scripts[0];
                const url = new URL(script.src, "https://example.test");
                assert.equal(url.pathname, "/auth");
                assert.equal(url.searchParams.get("tenant"), tenant);
                assert.equal(url.hash, fragment);
                assert.equal(url.searchParams.get("marker"), params.marker);
                assert.equal(url.searchParams.get("channel_name"), channel);
                assert.equal(url.searchParams.get("socket_id"), "1.2");
                if (options.channelAuthorization) assert.equal(url.searchParams.get("dynamic"), "value");
                const callback = url.searchParams.get("callback");
                const [, id] = /^Pusher\.auth_callbacks\['(\d+)'\]$/.exec(callback);
                assert.deepEqual(Object.keys(window.Pusher.auth_callbacks), [id]);
                return {script, callback: window.Pusher.auth_callbacks[id]};
            };
            const assertClean = () => {
                assert.deepEqual(scripts, []);
                assert.deepEqual(Object.keys(window.Pusher.auth_callbacks), []);
            };
            const auth = {auth: "test-key:signature"};
            let source = start();
            const sentBefore = send.mock.callCount();

            if (outcome === "insertion failure") {
                const insert = t.mock.method(head, "insertBefore", () => { throw new Error("Insertion failed"); });
                source.select("private-room", "message").addListener({next: assert.fail});
                insert.mock.restore();
            } else {
                const {script, callback} = request(source, "private-room");
                if (outcome === "success") {
                    callback(auth);
                    assert.deepEqual(send.mock.calls.at(-1).arguments, [
                        "pusher:subscribe", {auth: auth.auth, channel_data: undefined, channel: "private-room"}
                    ]);
                }
                if (outcome === "error") script.onerror();
                if (outcome === "missing callback") script.onload();
                if (outcome === "timeout") t.mock.timers.tick(10_000);
                if (outcome === "disposal") source.dispose();
                assert.equal(script.onerror, null);
                assert.equal(script.onload, null);
            }
            assertClean();
            assert.equal(send.mock.callCount(), sentBefore + Number(outcome === "success"));

            if (outcome === "disposal") source = start();
            request(source, "private-retry").callback(auth);
            assertClean();
            assert.deepEqual(send.mock.calls.at(-1).arguments, [
                "pusher:subscribe", {auth: auth.auth, channel_data: undefined, channel: "private-retry"}
            ]);
        });
    }
});
