const assert = require("node:assert/strict");
const attachMockTransport = require("./mock-transport.cjs");
const {before, test} = require("node:test");
const Stream = require("xstream").default;

const endpoint = "/test/channel-auth";
const fragment = "#details?tab=auth&callback=fragment";
const modernEndpoint = `${endpoint}?tenant=blue${fragment}`;
const channel = "private-chat";
const socketId = "123.456";
const scripts = new Set();
const head = {
    insertBefore: script => scripts.add(script),
};
let Pusher;
let makePusherDriver;

before(t => {
    const document = {
        body: {},
        head,
        getElementsByTagName: () => [head],
        location: {protocol: "https:"},
        createElement(type) {
            assert.equal(type, "script");
            return {remove() { scripts.delete(this); }};
        },
    };
    globalThis.window = {JSON, crypto: globalThis.crypto, navigator: {}};
    globalThis.self = globalThis.window;
    globalThis.document = document;
    Pusher = require("pusher-js/dist/web/pusher.js");
    t.mock.module("pusher-js", {defaultExport: Pusher});
    t.mock.method(Pusher.prototype, "connect", () => {});
    ({makePusherDriver} = require("../dist"));
});

for (const option of ["params", "paramsProvider"]) {
    for (const key of ["socket_id", "callback"]) {
        test(`browser JSONP sign-in rejects ${key} in ${option} before inserting a script`, t => {
            const insert = t.mock.method(head, "insertBefore", assert.fail);
            const params = {[key]: "secret"};
            const {pusher, sendEvent} = connect(t, false, {}, {
                transport: "jsonp", [option]: option === "params" ? params : () => params,
            });
            const errors = t.mock.fn();
            pusher.user.bind("pusher:signin_error", errors);
            pusher.signin();

            assertAuthError(errors, `Reserved user authentication parameter: ${key}`);
            assert.equal(insert.mock.callCount(), 0);
            assert.equal(sendEvent.mock.callCount(), 0);
            assert.deepEqual(Object.keys(window.Pusher.auth_callbacks), []);
        });
    }
}

test("browser JSONP sign-in sends ordinary parameters from one provider call", t => {
    const paramsProvider = t.mock.fn(() => ({dynamic: "a+b"}));
    const {pusher, sendEvent} = connect(t, false, {}, {
        endpoint: "/test/user-auth", transport: "jsonp", params: {channel_name: "a b"}, paramsProvider,
    });
    pusher.signin();

    const [script] = scripts;
    const url = new URL(script.src, "https://example.test");
    assert.equal(url.pathname, "/test/user-auth");
    assert.deepEqual(url.searchParams.getAll("socket_id"), [socketId]);
    assert.equal(url.searchParams.get("channel_name"), "a b");
    assert.equal(url.searchParams.get("dynamic"), "a+b");
    assert.equal(paramsProvider.mock.callCount(), 1);
    const [, id] = /^Pusher\.auth_callbacks\['(\d+)'\]$/.exec(url.searchParams.get("callback"));
    const data = {auth: "signin", user_data: '{"id":"alice"}'};
    window.Pusher.auth_callbacks[id](data);
    delete window.Pusher.auth_callbacks[id];
    script.remove();
    assert.deepEqual(sendEvent.mock.calls[0].arguments, ["pusher:signin", data]);
});

for (const option of ["params", "paramsProvider"]) {
    for (const key of ["socket_id", "channel_name", "callback"]) {
        test(`browser JSONP rejects reserved ${option} key ${key} before inserting a script`, t => {
            const insert = t.mock.method(head, "insertBefore", assert.fail);
            const params = {[key]: "custom value"};
            const {source, sendEvent} = connect(t, false, {[option]: option === "params" ? params : () => params});
            const errors = t.mock.fn();
            source.select(channel, "pusher:subscription_error").addListener({next: errors});

            assertAuthError(errors, `Reserved channel authorization parameter: ${key}`);
            assert.equal(insert.mock.callCount(), 0);
            assert.equal(sendEvent.mock.callCount(), 0);
            assert.deepEqual(Object.keys(window.Pusher.auth_callbacks), []);
        });
    }
}

for (const [queryKey, key] of [
    ["socket_id", "socket_id"],
    ["channel_name", "channel_name"],
    ["call%62ack", "callback"],
]) {
    test(`browser JSONP rejects reserved endpoint query key ${queryKey} before inserting a script`, t => {
        const insert = t.mock.method(head, "insertBefore", () => {});
        const {source, sendEvent} = connect(t, false, {endpoint: `${endpoint}?tenant=blue&${queryKey}=stale`});
        const errors = t.mock.fn();
        source.select(channel, "pusher:subscription_error").addListener({next: errors});

        assertAuthError(errors, `Reserved channel authorization parameter: ${key}`);
        assert.equal(insert.mock.callCount(), 0);
        assert.equal(sendEvent.mock.callCount(), 0);
        assert.deepEqual(Object.keys(window.Pusher.auth_callbacks), []);
    });
}

for (const outcome of ["success", "error", "missing callback", "invalid response", "timeout", "disposal", "legacy"]) {
    test(`browser JSONP authorization cleans up after ${outcome} and allows a later request`, t => {
        t.mock.timers.enable({apis: ["setTimeout"]});
        const legacy = outcome === "legacy";
        const {source, sendEvent} = connect(t, legacy);
        const errors = t.mock.fn();
        source.select(channel, "pusher:subscription_error").addListener({next: errors});
        const first = currentRequest(legacy);
        const lateCallback = window.Pusher.auth_callbacks[first.id];

        switch (outcome) {
            case "success":
            case "legacy":
                lateCallback({auth: "test-key:first"});
                assertSubscription(sendEvent, "test-key:first");
                break;
            case "error":
                first.script.onerror();
                assertAuthError(errors, "Channel authorization script failed to load");
                break;
            case "missing callback":
                first.script.onload();
                assertAuthError(errors, "JSONP channel authorization failed");
                break;
            case "invalid response":
                lateCallback({auth: 42});
                assertAuthError(errors, "Channel authorization response must contain an auth string");
                assert.equal(sendEvent.mock.callCount(), 0);
                break;
            case "timeout":
                t.mock.timers.tick(10_000);
                assertAuthError(errors, "Channel authorization timed out");
                break;
            case "disposal":
                source.dispose();
                assert.equal(errors.mock.callCount(), 0);
                break;
        }
        assertClean(first);

        const retry = ["error", "missing callback", "invalid response", "timeout"].includes(outcome)
            ? {source, sendEvent}
            : connect(t);
        retry.source.select(channel, "message").addListener({next() {}});
        const second = currentRequest();
        assert.notEqual(second.id, first.id);
        lateCallback({auth: "test-key:stale"});
        assert.equal(retry.sendEvent.mock.callCount(), 0);
        window.Pusher.auth_callbacks[second.id]({auth: "test-key:retry"});
        assertSubscription(retry.sendEvent, "test-key:retry");
        assertClean(second);
        retry.source.dispose();
    });
}

test("browser JSONP authorization uses the document root when the head is missing", t => {
    const documentElement = {insertBefore: t.mock.fn(script => scripts.add(script))};
    t.mock.method(Pusher.Runtime, "getDocument", () => ({...document, head: null, documentElement}));
    const {source, sendEvent} = connect(t);

    source.select(channel, "message").addListener({next() {}});
    const request = currentRequest();
    assert.equal(documentElement.insertBefore.mock.callCount(), 1);
    window.Pusher.auth_callbacks[request.id]({auth: "test-key:signature"});

    assertSubscription(sendEvent, "test-key:signature");
    assertClean(request);
});

test("browser JSONP redacts credentials and cleans up when script insertion throws", t => {
    const token = "synthetic-jsonp-token";
    const logs = [];
    const previousLog = Pusher.log;
    Pusher.log = message => logs.push(message);
    t.after(() => { Pusher.log = previousLog; });
    const {source, sendEvent} = connect(t, false, {params: {marker: "test marker & value", token}});
    const errors = t.mock.fn();
    let first;
    const insert = t.mock.method(head, "insertBefore", script => {
        scripts.add(script);
        first = currentRequest();
        throw new Error(script.src);
    });
    source.select(channel, "pusher:subscription_error").addListener({next: errors});
    assert.ok(first.script.src.includes(token));
    const message = "JSONP channel authorization setup failed";
    assertAuthError(errors, message);
    assert.ok(logs.some(log => log.includes(message)));
    assert.ok(logs.every(log => !log.includes(token)));
    assertClean(first);

    insert.mock.restore();
    source.select(channel, "message").addListener({next() {}});
    const retry = currentRequest();
    window.Pusher.auth_callbacks[retry.id]({auth: "test-key:retry"});
    assertSubscription(sendEvent, "test-key:retry");
    assertClean(retry);
});

function connect(t, legacy = false, authorizationOverrides = {}, userAuthentication) {
    const params = {marker: "test marker & value"};
    const options = legacy
        ? {authEndpoint: endpoint, authTransport: "jsonp", auth: {params}}
        : {channelAuthorization: {
            endpoint: modernEndpoint, transport: "jsonp", params, paramsProvider: () => ({dynamic: "a+b"}),
            ...authorizationOverrides,
        }};
    const source = makePusherDriver("test-key", {cluster: "test", userAuthentication, ...options})(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    pusher.connection.socket_id = socketId;
    return {source, pusher, sendEvent: t.mock.method(pusher, "send_event", () => true)};
}

function currentRequest(legacy = false) {
    assert.equal(scripts.size, 1);
    const [script] = scripts;
    const url = new URL(script.src, "https://example.test");
    assert.equal(url.pathname, endpoint);
    assert.equal(url.searchParams.get("tenant"), legacy ? null : "blue");
    assert.equal(url.hash, legacy ? "" : fragment);
    assert.equal(url.searchParams.get("socket_id"), socketId);
    assert.equal(url.searchParams.get("channel_name"), channel);
    assert.equal(url.searchParams.get("marker"), "test marker & value");
    assert.equal(url.searchParams.get("dynamic"), legacy ? null : "a+b");
    const callback = url.searchParams.get("callback");
    const [, id] = /^Pusher\.auth_callbacks\['(\d+)'\]$/.exec(callback);
    assert.equal(typeof window.Pusher.auth_callbacks[id], "function");
    return {script, id};
}

function assertClean({script, id}) {
    assert.equal(scripts.has(script), false);
    assert.equal(script.onerror, null);
    assert.equal(script.onload, null);
    assert.equal(Object.hasOwn(window.Pusher.auth_callbacks, id), false);
}

function assertSubscription(sendEvent, auth) {
    assert.deepEqual(sendEvent.mock.calls.map(call => call.arguments), [
        ["pusher:subscribe", {auth, channel, channel_data: undefined}],
    ]);
}

function assertAuthError(errors, error) {
    assert.deepEqual(errors.mock.calls.map(call => call.arguments), [[{type: "AuthError", error}]]);
}
