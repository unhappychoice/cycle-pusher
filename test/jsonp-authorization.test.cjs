const assert = require("node:assert/strict");
const {EventEmitter} = require("node:events");
const authorizationParams = require("./authorization-params.cjs");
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
    globalThis.window = {JSON, crypto: globalThis.crypto, navigator: {}, clearTimeout: id => clearTimeout(id)};
    globalThis.self = globalThis.window;
    globalThis.document = document;
    Pusher = require("pusher-js/dist/web/pusher.js");
    t.mock.module("pusher-js", {defaultExport: Pusher});
    t.mock.method(Pusher.prototype, "connect", () => {});
    ({makePusherDriver} = require("../dist"));
});

for (const [name, prototype] of [["inherited properties", {internalToken: "sample"}], ["a null prototype", null]]) {
    test(`JSONP authorization sends only own parameters with ${name}`, t => {
        const {source} = connect(t, false, authorizationParams(prototype));
        source.select(channel, "message").addListener({next() {}});
        assertOwnParams();
    });

    test(`JSONP sign-in sends only own parameters with ${name}`, t => {
        const {pusher} = signinClient(t, authorizationParams(prototype));
        pusher.signin();
        assertOwnParams();
    });
}

function assertOwnParams() {
    assert.equal(scripts.size, 1);
    const [script] = scripts;
    const {searchParams} = new URL(script.src, "https://example.test");
    assert.deepEqual(searchParams.getAll("locale"), ["en US"]);
    assert.deepEqual(searchParams.getAll("scope"), ["a&b"]);
    assert.equal(searchParams.has("internalToken"), false);
}

for (const flow of ["channel authorization", "sign-in"]) {
    test(`disposal while resolving JSONP ${flow} parameters prevents script creation`, t => {
        t.mock.timers.enable({apis: ["setTimeout"]});
        const paramsProvider = t.mock.fn(() => {
            source.dispose();
            return {};
        });
        const {source} = flow === "sign-in" ? signinClient(t, {paramsProvider}) : connect(t, false, {paramsProvider});
        const create = t.mock.method(document, "createElement");
        const {config} = Pusher.instances.at(-1);
        const callback = t.mock.fn();

        if (flow === "sign-in") config.userAuthenticator({socketId}, callback);
        else config.channelAuthorizer({channelName: channel, socketId}, callback);
        t.mock.timers.tick(10_000);

        assert.equal(paramsProvider.mock.callCount(), 1);
        assert.equal(create.mock.callCount(), 0);
        assert.deepEqual(Object.keys(window.Pusher.auth_callbacks), []);
        assert.equal(callback.mock.callCount(), 0);
    });
}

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

function connect(t, legacy = false, authorizationOverrides = {}) {
    const params = {marker: "test marker & value"};
    const options = legacy
        ? {authEndpoint: endpoint, authTransport: "jsonp", auth: {params}}
        : {channelAuthorization: {
            endpoint: modernEndpoint, transport: "jsonp", params, paramsProvider: () => ({dynamic: "a+b"}),
            ...authorizationOverrides,
        }};
    const source = makePusherDriver("test-key", {cluster: "test", ...options})(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    pusher.connection.state = "connected";
    attachMockTransport(pusher.connection);
    pusher.connection.socket_id = socketId;
    return {source, sendEvent: t.mock.method(pusher, "send_event", () => true)};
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

const signinData = {auth: "signin", user_data: JSON.stringify({id: "alice"})};
const token = "synthetic-signin-token";

for (const option of ["params", "paramsProvider"]) {
    for (const key of ["socket_id", "callback"]) {
        test(`browser JSONP sign-in rejects ${key} in ${option} before inserting a script`, t => {
            const insert = t.mock.method(head, "insertBefore", assert.fail);
            const params = {[key]: "secret"};
            const {pusher, errors, sendEvent} = signinClient(t, {
                [option]: option === "params" ? params : () => params,
            });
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
    const {pusher, sendEvent} = signinClient(t, {
        endpoint: "/test/user-auth", params: {channel_name: "a b"}, paramsProvider,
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
    window.Pusher.auth_callbacks[id](signinData);
    assertClean({script, id});
    assert.deepEqual(sendEvent.mock.calls[0].arguments, ["pusher:signin", signinData]);
});

test("JSONP sign-in rejects a reserved endpoint callback before inserting a script", t => {
    const insert = t.mock.method(head, "insertBefore", assert.fail);
    const {pusher, errors, sendEvent} = signinClient(t, {endpoint: "/user-auth?call%62ack=stale"});
    pusher.signin();

    assertAuthError(errors, "Reserved user authentication parameter: callback");
    assert.equal(insert.mock.callCount(), 0);
    assert.equal(sendEvent.mock.callCount(), 0);
    assert.deepEqual(Object.keys(window.Pusher.auth_callbacks), []);
});

for (const [outcome, error, throwingField] of [
    ["success"],
    ["error", "User authentication script failed to load"],
    ["missing callback", "JSONP user authentication failed"],
    ["invalid response", "Invalid user authentication response"],
    ["throwing auth getter", "Invalid user authentication response", "auth"],
    ["throwing user_data getter", "Invalid user authentication response", "user_data"],
    ["timeout", "User authentication timed out"],
    ["closed"],
    ["connecting"],
    ["disconnected"],
    ["disposal"],
    ["insertion failure", "JSONP user authentication setup failed"],
]) {
    test(`browser JSONP sign-in cleans up after ${outcome} and allows another sign-in`, t => {
        t.mock.timers.enable({apis: ["setTimeout"]});
        const {source, pusher, sendEvent, errors} = signinClient(t);
        const {connection} = pusher;
        let first;
        if (outcome === "insertion failure") {
            const insert = t.mock.method(head, "insertBefore", script => {
                scripts.add(script);
                first = signinRequest();
                throw new Error(token);
            });
            pusher.signin();
            insert.mock.restore();
        } else {
            pusher.signin();
            first = signinRequest();
        }
        switch (outcome) {
            case "throwing auth getter":
            case "throwing user_data getter":
                first.callback({...signinData, get [throwingField]() { throw new Error(token); }});
                t.mock.timers.tick(10_000);
                break;
            case "success": first.callback(signinData); break;
            case "error": first.script.onerror(); break;
            case "missing callback": first.script.onload(); break;
            case "invalid response": first.callback({auth: "missing user data"}); break;
            case "timeout": t.mock.timers.tick(10_000); break;
            case "closed": connection.connection.emit("closed"); break;
            case "connecting":
            case "disconnected": connection.updateState(outcome); break;
            case "disposal": source.dispose(); break;
        }
        assertClean(first);
        assert.equal(scripts.size, 0);
        assert.deepEqual(sendEvent.mock.calls.map(call => call.arguments),
            outcome === "success" ? [["pusher:signin", signinData]] : []);
        if (error) assertAuthError(errors, error);
        else assert.equal(errors.mock.callCount(), 0);

        sendEvent.mock.resetCalls();
        const retry = outcome === "disposal" ? signinClient(t) : {pusher, sendEvent};
        if (outcome === "disposal") retry.pusher.signin();
        else {
            connection.updateState("connecting");
            handshake(connection);
        }
        const second = signinRequest();
        assert.notEqual(second.id, first.id);
        first.callback({...signinData, auth: "stale"});
        assert.equal(sendEvent.mock.callCount(), 0);
        assert.equal(errors.mock.callCount(), error ? 1 : 0);
        second.callback(signinData);
        assert.deepEqual(retry.sendEvent.mock.calls.map(call => call.arguments), [["pusher:signin", signinData]]);
        assertClean(second);
    });
}

for (const field of ["auth", "user_data"]) {
    test(`JSONP sign-in delivers the validated ${field} without reading it again`, t => {
        const {pusher} = signinClient(t);
        const result = t.mock.fn();
        pusher.config.userAuthenticator({socketId}, result);
        const request = signinRequest();
        let reads = 0;
        request.callback({
            ...signinData,
            extra: token,
            get [field]() { return ++reads === 1 ? signinData[field] : undefined; },
        });

        assert.deepEqual(result.mock.calls.map(call => call.arguments), [[null, signinData]]);
        assert.equal(reads, 1);
        assertClean(request);
    });
}

test("a replacement JSONP sign-in retires the previous request on the same socket", t => {
    const {pusher, sendEvent} = signinClient(t);
    pusher.signin();
    const first = signinRequest();
    const result = t.mock.fn();
    pusher.config.userAuthenticator({socketId}, result);
    assertClean(first);
    const second = signinRequest();
    first.callback(signinData);
    assert.equal(sendEvent.mock.callCount(), 0);
    second.callback(signinData);
    assert.deepEqual(result.mock.calls.map(call => call.arguments), [[null, signinData]]);
    assertClean(second);
});

function signinClient(t, overrides = {}) {
    const userAuthentication = {
        transport: "jsonp", params: {token}, paramsProvider: () => ({dynamic: "a+b"}),
        ...overrides,
    };
    const source = makePusherDriver("test-key", {cluster: "test", userAuthentication})(Stream.empty());
    t.after(() => source.dispose());
    const pusher = Pusher.instances.at(-1);
    handshake(pusher.connection);
    const errors = t.mock.fn();
    pusher.user.bind("pusher:signin_error", errors);
    return {source, pusher, errors, sendEvent: t.mock.method(pusher, "send_event", () => true)};
}

function handshake(connection) {
    const transport = new EventEmitter();
    Object.assign(transport, {
        id: socketId, bind: transport.on, unbind: transport.off, close() {}, handlesActivityChecks: () => true,
    });
    connection.handshakeCallbacks.connected({connection: transport, activityTimeout: 120_000});
}

function signinRequest() {
    assert.equal(scripts.size, 1);
    const [script] = scripts;
    const url = new URL(script.src, "https://example.test");
    assert.equal(url.pathname, "/pusher/user-auth");
    assert.equal(url.searchParams.get("socket_id"), socketId);
    assert.equal(url.searchParams.has("channel_name"), false);
    assert.equal(url.searchParams.get("token"), token);
    assert.equal(url.searchParams.get("dynamic"), "a+b");
    const [, id] = /^Pusher\.auth_callbacks\['(\d+)'\]$/.exec(url.searchParams.get("callback"));
    return {script, id, callback: window.Pusher.auth_callbacks[id]};
}
