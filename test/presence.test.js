const assert = require("node:assert/strict");
const {EventEmitter} = require("node:events");
const {test} = require("node:test");
const {setTimeout: delay} = require("node:timers/promises");
const Pusher = require("pusher-js");
const {MainPusherSource} = require("../dist/MainPusherSource");
const {MEMBER_ADDED, MEMBER_REMOVED, SUBSCRIPTION_SUCCEEDED} = require("../dist/members");

function presenceChannel(roster, subscribed = true) {
    let enumerations = 0;
    let emit;
    return {
        subscribed,
        members: {
            members: new Proxy(roster, {
                ownKeys(target) {
                    enumerations++;
                    return Reflect.ownKeys(target);
                }
            })
        },
        bind_global(listener) {
            emit = listener;
        },
        unbind_global(listener) {
            assert.equal(emit, listener);
            emit = undefined;
        },
        get enumerations() {
            return enumerations;
        },
        emit(event, data) {
            emit?.(event, data);
        }
    };
}

function sourceFor(channels) {
    return new MainPusherSource({
        connection: createConnection(),
        channels: {add: name => channels[name]},
        subscribe: name => channels[name],
        unsubscribe() {},
        channel: name => channels[name]
    });
}

function observe(stream) {
    const values = [];
    const subscription = stream.subscribe({next: value => values.push(value)});
    return {values, unsubscribe: () => subscription.unsubscribe()};
}

test("a successful presence subscription clears a buffered authorization failure", (t) => {
    const channelName = "presence-room";
    const errorEvent = "pusher:subscription_error";
    const channel = presenceChannel({alice: "Alice"}, false);
    const source = sourceFor({[channelName]: channel});
    const subscribe = t.mock.method(source.pusher, "subscribe", () => {
        channel.emit(errorEvent, {type: "AuthError", error: "Authorization denied"});
    });
    const roster = observe(source.selectMembers(channelName));
    assert.deepEqual(roster.values, []);

    subscribe.mock.restore();
    channel.subscribed = true;
    channel.emit(SUBSCRIPTION_SUCCEEDED);
    assert.deepEqual(roster.values, [[{id: "alice", info: "Alice"}]]);
    assert.deepEqual(observe(source.select(channelName, errorEvent)).values, []);
});

test("independent presence selectors share one roster enumeration per join and leave", (t) => {
    const roster = {alice: "Alice"};
    const channel = presenceChannel(roster, false);
    const source = sourceFor({"presence-room": channel});
    const subscribe = t.mock.method(source.pusher, "subscribe");
    const bindGlobal = t.mock.method(channel, "bind_global");
    const first$ = source.selectMembers("presence-room");
    assert.equal(subscribe.mock.callCount(), 0);
    assert.equal(bindGlobal.mock.callCount(), 0);
    const first = observe(first$);
    assert.deepEqual(first.values, []);

    channel.subscribed = true;
    channel.emit(SUBSCRIPTION_SUCCEEDED);
    const second = observe(source.selectMembers("presence-room"));
    const third = observe(source.selectMembers("presence-room"));
    assert.equal(subscribe.mock.callCount(), 1);
    assert.equal(bindGlobal.mock.callCount(), 1);
    const alice = {id: "alice", info: "Alice"};
    const bob = {id: "bob", info: "Bob"};
    assert.deepEqual(second.values, [[alice]]);
    assert.deepEqual(third.values, [[alice]]);
    assert.equal(channel.enumerations, 1);

    channel.emit("message");
    assert.equal(channel.enumerations, 1);
    const added = observe(source.selectMemberAdded("presence-room"));

    roster.bob = "Bob";
    channel.emit(MEMBER_ADDED, bob);
    assert.equal(channel.enumerations, 2);
    assert.deepEqual(first.values[1], [alice, bob]);
    assert.deepEqual(second.values[1], [alice, bob]);
    assert.deepEqual(added.values, [bob]);
    assert.deepEqual(observe(source.selectMembers("presence-room")).values, [[alice, bob]]);
    assert.equal(channel.enumerations, 2);

    delete roster.alice;
    channel.emit(MEMBER_REMOVED);
    assert.equal(channel.enumerations, 3);
    assert.deepEqual(first.values[2], [bob]);
    assert.deepEqual(second.values[2], [bob]);
});

test("a roster selector started in an earlier member-added listener sees the current roster once", () => {
    const roster = {alice: "Alice"};
    const channel = presenceChannel(roster);
    const source = sourceFor({"presence-room": channel});
    let late;
    source.selectMemberAdded("presence-room").addListener({
        next: () => {
            late = observe(source.selectMembers("presence-room"));
        }
    });
    const active = observe(source.selectMembers("presence-room"));

    const alice = {id: "alice", info: "Alice"};
    const bob = {id: "bob", info: "Bob"};
    roster.bob = bob.info;
    channel.emit(MEMBER_ADDED, bob);

    assert.deepEqual(late.values, [[alice, bob]]);
    assert.deepEqual(active.values, [[alice], [alice, bob]]);
    assert.equal(channel.enumerations, 2);
});

test("a join deep-copies each roster property once for one presence selector", t => {
    const roster = {alice: {profile: {nickname: "Alice"}}};
    const channel = presenceChannel(roster);
    const source = sourceFor({"presence-room": channel});
    const observed = observe(source.selectMembers("presence-room"));

    roster.bob = {profile: {nickname: "Bob"}};
    const defineProperty = t.mock.method(Object, "defineProperty");
    channel.emit(MEMBER_ADDED);
    const copiedProperties = defineProperty.mock.calls
        .map(({arguments: [, key]}) => key)
        .filter(key => key === "profile" || key === "nickname");
    defineProperty.mock.restore();

    assert.deepEqual(copiedProperties, ["nickname", "profile", "nickname", "profile"]);
    assert.deepEqual(observed.values[1], [
        {id: "alice", info: roster.alice},
        {id: "bob", info: roster.bob}
    ]);
});

test("independent presence selectors share the initial read of a subscribed channel", () => {
    const channel = presenceChannel({alice: "Alice"});
    const source = sourceFor({"presence-room": channel});
    [1, 2, 3].forEach(() => {
        const selector = observe(source.selectMembers("presence-room"));
        assert.deepEqual(selector.values, [[{id: "alice", info: "Alice"}]]);
    });
    assert.equal(channel.enumerations, 1);
});

test("a synchronous subscription success emits the initial roster once", t => {
    const channel = presenceChannel({alice: "Alice"}, false);
    const source = sourceFor({"presence-room": channel});
    t.mock.method(source.pusher, "subscribe", () => {
        channel.subscribed = true;
        channel.emit(SUBSCRIPTION_SUCCEEDED);
        return channel;
    });

    assert.deepEqual(observe(source.selectMembers("presence-room")).values, [
        [{id: "alice", info: "Alice"}]
    ]);
    assert.equal(channel.enumerations, 1);
});

test("new presence selectors wait for resubscription when a shared roster is active", () => {
    const roster = {alice: "Alice"};
    const channel = presenceChannel(roster);
    const source = sourceFor({"presence-room": channel});
    const active = observe(source.selectMembers("presence-room"));

    channel.subscribed = false;
    const waiting = observe(source.selectMembers("presence-room"));
    const alsoWaiting = observe(source.selectMembers("presence-room"));
    assert.deepEqual(waiting.values, []);
    assert.deepEqual(alsoWaiting.values, []);
    assert.equal(channel.enumerations, 1);

    delete roster.alice;
    roster.bob = "Bob";
    channel.subscribed = true;
    channel.emit(SUBSCRIPTION_SUCCEEDED);

    const snapshot = [{id: "bob", info: "Bob"}];
    assert.deepEqual(active.values, [[{id: "alice", info: "Alice"}], snapshot]);
    assert.deepEqual(waiting.values, [snapshot]);
    assert.deepEqual(alsoWaiting.values, [snapshot]);
    assert.equal(channel.enumerations, 2);
});

test("mutating a presence snapshot does not affect other selectors", () => {
    const roster = {alice: {profile: {name: "Alice"}}};
    const channel = presenceChannel(roster);
    const source = sourceFor({"presence-room": channel});
    const first$ = source.selectMembers("presence-room");
    const second$ = source.selectMembers("presence-room");

    first$.subscribe({next: members => {
        members[0].id = "changed";
        members[0].info.profile.name = "Changed";
        members.pop();
    }});
    const second = observe(second$);

    channel.emit(MEMBER_ADDED);
    const snapshot = [{id: "alice", info: {profile: {name: "Alice"}}}];
    assert.deepEqual(second.values, [snapshot, snapshot]);
    assert.deepEqual(roster.alice, snapshot[0].info);
    assert.deepEqual(observe(source.selectMembers("presence-room")).values, [snapshot]);
    assert.equal(channel.enumerations, 2);
});

test("presence selectors forward errors while copying nested member info", () => {
    const failure = new Error("Member info unavailable");
    const roster = {alice: {profile: {}}};
    const channel = presenceChannel(roster);
    const source = sourceFor({"presence-room": channel});
    const errors = [[], []];

    errors.forEach(received => source.selectMembers("presence-room").addListener({
        error: error => received.push(error)
    }));
    Object.defineProperty(roster.alice.profile, "name", {
        enumerable: true,
        get() {
            throw failure;
        }
    });

    channel.emit(MEMBER_ADDED);
    assert.deepEqual(errors, [[failure], [failure]]);
});

test("presence selectors forward shared roster conversion errors even if an error handler throws", t => {
    const report = t.mock.method(console, "error", () => {});
    const handlerFailure = new Error("Error handler failed");
    const failure = new Error("Roster unavailable");
    const channel = presenceChannel({});
    const source = sourceFor({"presence-room": channel});
    const errors = [[], []];

    errors.forEach((received, index) => source.selectMembers("presence-room").addListener({
        error: error => {
            received.push(error);
            if (index === 0) throw handlerFailure;
        }
    }));
    Object.defineProperty(channel.members, "members", {
        get() {
            throw failure;
        }
    });

    channel.emit(MEMBER_ADDED);
    errors.forEach(received => assert.equal(received[0], failure));
    assert.deepEqual(report.mock.calls.map(call => call.arguments), [
        ["Pusher receive selector threw", handlerFailure]
    ]);
    assert.equal(source.channelState.memberStreams.size, 0);
});

test("a presence selector forwards synchronous errors while reading the initial roster", () => {
    const failure = new Error("Roster unavailable");
    const channel = presenceChannel({
        get alice() {
            throw failure;
        }
    });
    const source = sourceFor({"presence-room": channel});
    const errors = [];
    source.selectMembers("presence-room").addListener({error: error => errors.push(error)});

    assert.equal(errors[0], failure);
});

test("presence selectors receive snapshots and updates for their own channels", () => {
    const roster = {alice: "Alice"};
    const room = presenceChannel(roster);
    const lobby = presenceChannel({bob: "Bob"});
    const source = sourceFor({"presence-room": room, "presence-lobby": lobby});
    const roomListener = observe(source.selectMembers("presence-room"));
    const lobbyListener = observe(source.selectMembers("presence-lobby"));

    assert.deepEqual(roomListener.values, [[{id: "alice", info: "Alice"}]]);
    assert.deepEqual(lobbyListener.values, [[{id: "bob", info: "Bob"}]]);

    delete roster.alice;
    room.emit(MEMBER_REMOVED);
    assert.deepEqual(roomListener.values[1], []);
    assert.equal(lobbyListener.values.length, 1);
    assert.equal(lobby.enumerations, 1);
});

test("unused and stopped presence selectors leave no cached rosters across rooms", {timeout: 1000}, async t => {
    const names = ["presence-room", "presence-lobby", "presence-hall"];
    const source = sourceFor(Object.fromEntries(names.map(name => [name, presenceChannel({})])));
    const {memberStreams} = source.channelState;
    const unused = names.map(name => source.selectMembers(name));
    assert.equal(memberStreams.size, 0);

    for (const [index, selector] of unused.entries()) {
        const active = observe(selector);
        assert.deepEqual([...memberStreams.keys()], [names[index]]);
        const {promise: released, resolve} = Promise.withResolvers();
        const unsubscribe = t.mock.method(source.pusher, "unsubscribe", resolve);
        active.unsubscribe();
        assert.equal(await released, names[index]);
        unsubscribe.mock.restore();
        assert.equal(memberStreams.size, 0);
    }
});

test("a restarted presence selector shares roster updates after all listeners stop", {timeout: 1000}, async t => {
    const roster = {alice: "Alice"};
    const channel = presenceChannel(roster);
    const source = sourceFor({"presence-room": channel});
    const selector = source.selectMembers("presence-room");
    const {promise: unbound, resolve} = Promise.withResolvers();
    const unbindGlobal = channel.unbind_global;
    const unbind = t.mock.method(channel, "unbind_global", listener => {
        unbindGlobal(listener);
        resolve();
    });
    const first = observe(selector);
    const second = observe(source.selectMembers("presence-room"));
    first.unsubscribe();
    await delay(0);
    assert.equal(unbind.mock.callCount(), 0);
    assert.equal(source.channelState.memberStreams.size, 1);

    second.unsubscribe();
    await unbound;
    assert.equal(unbind.mock.callCount(), 1);
    assert.equal(source.channelState.memberStreams.size, 0);
    assert.equal(channel.enumerations, 1);

    delete roster.alice;
    const fresh = observe(source.selectMembers("presence-room"));
    const restarted = observe(selector);
    assert.deepEqual(fresh.values, [[]]);
    assert.deepEqual(restarted.values, [[]]);
    assert.equal(channel.enumerations, 2);

    const enumerations = channel.enumerations;
    roster.bob = "Bob";
    channel.emit(MEMBER_ADDED);
    const snapshot = [{id: "bob", info: "Bob"}];
    assert.deepEqual(fresh.values, [[], snapshot]);
    assert.deepEqual(restarted.values, [[], snapshot]);
    assert.equal(channel.enumerations, enumerations + 1);
});

test("a presence selector replays its latest roster to a later listener", () => {
    const roster = {alice: "Alice"};
    const channel = presenceChannel(roster);
    const source = sourceFor({"presence-room": channel});
    const selector = source.selectMembers("presence-room");
    const first = observe(selector);
    const alice = {id: "alice", info: "Alice"};
    const bob = {id: "bob", info: "Bob"};

    roster.bob = "Bob";
    channel.emit(MEMBER_ADDED);
    const second = observe(selector);
    assert.deepEqual(second.values, [[alice, bob]]);
    assert.equal(channel.enumerations, 2);

    delete roster.alice;
    channel.emit(MEMBER_REMOVED);
    assert.deepEqual(first.values, [[alice], [alice, bob], [bob]]);
    assert.deepEqual(second.values, [[alice, bob], [bob]]);
    assert.equal(channel.enumerations, 3);
});

["connecting", "disconnected"].forEach(state => {
    test(`selectMembers emits an empty reset roster on ${state} before subscription succeeds`, t => {
        const channelName = "presence-room";
        const channel = presenceChannel({}, false);
        const source = sourceFor({[channelName]: channel});
        const resets = observe(source.selectChannelResets());
        const success = observe(source.select(channelName, SUBSCRIPTION_SUCCEEDED));
        const roster = observe(source.selectMembers(channelName));
        t.after(() => {
            resets.unsubscribe();
            success.unsubscribe();
            roster.unsubscribe();
        });
        assert.deepEqual(roster.values, []);

        source.pusher.connection.emit(state);
        assert.deepEqual(roster.values, [[]]);
        assert.deepEqual(resets.values, [undefined]);
        assert.deepEqual(success.values, []);

        channel.subscribed = true;
        channel.emit(SUBSCRIPTION_SUCCEEDED, channel.members);
        assert.deepEqual(roster.values, [[], []]);
        assert.deepEqual(resets.values, [undefined]);
        assert.equal(success.values.length, 1);
    });

    test(`a throwing public reset observer cannot prevent presence resets on ${state}`, t => {
        const source = sourceFor({
            "presence-room": presenceChannel({alice: "Alice"}),
            "presence-lobby": presenceChannel({bob: "Bob"})
        });
        const next = t.mock.fn(() => { throw new Error("Public reset observer failed"); });
        const resets = source.selectChannelResets().subscribe({next});
        const room = observe(source.selectMembers("presence-room"));
        const lobby = observe(source.selectMembers("presence-lobby"));
        const subscription = observe(source.selectSubscriptionState("presence-room"));
        t.after(() => {
            resets.unsubscribe();
            room.unsubscribe();
            lobby.unsubscribe();
            subscription.unsubscribe();
        });
        assert.deepEqual(room.values, [[{id: "alice", info: "Alice"}]]);
        assert.deepEqual(lobby.values, [[{id: "bob", info: "Bob"}]]);

        assert.doesNotThrow(() => source.pusher.connection.emit(state));

        assert.equal(next.mock.callCount(), 1);
        assert.deepEqual(room.values, [[{id: "alice", info: "Alice"}], []]);
        assert.deepEqual(lobby.values, [[{id: "bob", info: "Bob"}], []]);
        assert.deepEqual(subscription.values, [{status: "ready"}, {status: "joining"}]);
    });

    test(`selectMembers retains the roster after transport closure until Pusher emits ${state}`, () => {
        const alice = {id: "alice", info: {name: "Alice"}};
        const bob = {id: "bob", info: {name: "Bob"}};
        const connection = createConnection();
        connection.state = "connected";
        connection.connection = createConnection();
        let emit;
        const channel = {
            subscribed: true,
            members: {members: {alice: alice.info}},
            bind_global: listener => { emit = listener; },
        };
        const resetChannel = () => {
            channel.subscribed = false;
            channel.members.members = {};
        };
        connection.bind(state, resetChannel);
        const source = new MainPusherSource({
            connection,
            channels: {add: () => channel},
            allChannels: () => [channel],
            subscribe: () => channel,
            channel: () => channel,
        });
        const members$ = source.selectMembers("presence-room");
        const rostersAtReset = [];
        const subscription = observe(source.selectSubscriptionState("presence-room"));
        const first = [];
        const second = [];

        members$.addListener({next: roster => first.push(roster)});
        source.selectChannelResets().addListener({next: () => rostersAtReset.push(first.at(-1))});
        assert.deepEqual(first, [[alice]]);

        const transport = connection.connection;
        connection.connection = null;
        transport.emit("closed");
        assert.deepEqual(rostersAtReset, [[alice]]);
        assert.deepEqual(subscription.values, [{status: "ready"}, {status: "joining"}]);
        assert.deepEqual(first, [[alice]]);
        assert.deepEqual(observe(members$.take(1)).values, [[alice]]);
        const independent = observe(source.selectMembers("presence-room"));
        assert.deepEqual(independent.values, [[alice]]);

        const states = [];
        let waiting;
        let rosterAtTransition;
        source.connectionState().addListener({
            next: current => {
                states.push(current);
                if (current === state) {
                    rosterAtTransition = first.slice();
                    waiting = observe(source.selectMembers("presence-room"));
                }
            }
        });
        connection.state = state;
        connection.emit("state_change", {previous: "connected", current: state});
        connection.emit(state);
        assert.deepEqual(rostersAtReset, [[alice], []]);
        assert.deepEqual(states, ["connected", state]);
        assert.deepEqual(rosterAtTransition, [[alice], []]);
        assert.deepEqual(first, [[alice], []]);
        assert.deepEqual(independent.values, [[alice], []]);
        emit(MEMBER_ADDED, bob);
        assert.deepEqual(waiting.values, []);
        assert.deepEqual(first, [[alice], []]);
        members$.addListener({next: roster => second.push(roster)});
        assert.deepEqual(second, [[]]);

        channel.members.members = {bob: bob.info};
        channel.subscribed = true;
        emit("pusher:subscription_succeeded", channel.members);
        assert.deepEqual(first, [[alice], [], [bob]]);
        assert.deepEqual(second, [[], [bob]]);
        assert.deepEqual(independent.values, [[alice], [], [bob]]);
        assert.deepEqual(waiting.values, [[bob]]);
    });
});

test("isolated selectMembers reads the roster from its scoped presence channel", (t) => {
    const alice = { id: "alice", info: { name: "Alice" } };
    const channelName = "presence-room1.members";
    const channel = {
        subscribed: true,
        members: { members: { alice: alice.info } },
        bind_global: () => {},
        unbind_global() {},
    };
    const source = new MainPusherSource({
        connection: createConnection(),
        channels: { add: () => channel },
        unsubscribe() {},
        subscribe: name => {
            assert.equal(name, channelName);
            return channel;
        },
        channel: name => {
            assert.equal(name, channelName);
            return channel;
        },
    });
    const scoped = source.isolateSource(source, "room1");
    const rosters = [];
    const subscription = scoped.selectMembers("presence-members").subscribe({ next: roster => rosters.push(roster) });
    t.after(() => subscription.unsubscribe());

    assert.deepEqual(rosters, [[alice]]);
});

test("isolated presence selectors receive join and leave events only from their scoped channel", (t) => {
    const receive = new Map();
    const source = new MainPusherSource({
        connection: {bind() {}},
        channel: () => undefined,
        unsubscribe() {},
        subscribe() {},
        channels: {add: name => ({
            bind_global: listener => receive.set(name, listener),
            unbind_global: () => receive.delete(name),
        })},
    });
    const scoped = source.isolateSource(source, "room1");
    const joined = [];
    const left = [];
    const added = scoped.selectMemberAdded("presence-members").subscribe({ next: member => joined.push(member) });
    const removed = scoped.selectMemberRemoved("presence-members").subscribe({ next: member => left.push(member) });
    const unscoped = source.selectMemberAdded("presence-members").subscribe({ next: () => {} });

    t.after(() => {
        added.unsubscribe();
        removed.unsubscribe();
        unscoped.unsubscribe();
    });

    const alice = { id: "alice", info: { name: "Alice" } };
    const bob = { id: "bob", info: { name: "Bob" } };
    const emit = receive.get("presence-room1.members");
    const emitUnscoped = receive.get("presence-members");
    assert.equal(typeof emit, "function");
    assert.equal(typeof emitUnscoped, "function");
    emitUnscoped("pusher:member_added", bob);
    emitUnscoped("pusher:member_removed", bob);
    emit("pusher:member_added", alice);
    emit("pusher:member_removed", alice);

    assert.deepEqual(joined, [alice]);
    assert.deepEqual(left, [alice]);
});

function createConnection() {
    const events = new EventEmitter();
    return {
        bind: events.on.bind(events),
        unbind: events.off.bind(events),
        emit: events.emit.bind(events),
    };
}

const room = "presence-room";

function presence(t) {
    t.mock.method(Pusher.prototype, "connect", () => {});
    const pusher = new Pusher("test-key", {cluster: "eu"});
    const channel = pusher.subscribe(room);
    const source = new MainPusherSource(pusher);
    const send = (event, data) =>
        channel.handleEvent({
            event: `pusher_internal:${event}`,
            data
        });

    return {source, channel, send};
}

function readRoster(source) {
    let roster;
    const listener = {
        next: members => {
            roster = members;
        }
    };
    const stream = source.selectMembers(room);
    stream.addListener(listener);
    stream.removeListener(listener);
    return roster;
}

const successSelectors = {
    select: source => source.select(room, SUBSCRIPTION_SUCCEEDED),
    selectWithMetadata: source =>
        source.selectWithMetadata(room, SUBSCRIPTION_SUCCEEDED).map(event => {
            assert.deepEqual(event.metadata, {});
            return event.data;
        })
};

Object.entries(successSelectors).forEach(([name, select]) => {
    test(`${name} detaches the subscription payload from the SDK roster`, t => {
        const {source, channel, send} = presence(t);
        t.after(() => source.dispose());
        const {values} = observe(select(source));
        const alice = {id: "alice", info: {profile: {name: "Alice"}}};
        channel.members.setMyID(alice.id);
        send("subscription_succeeded", {presence: {hash: {alice: alice.info}, count: 1}});

        assert.equal(values.length, 1);
        const [snapshot] = values;
        const bob = {id: "bob", info: {profile: {name: "Bob"}}};
        send("member_added", {user_id: bob.id, user_info: bob.info});
        assert.equal(channel.members.count, 2);
        assert.equal(snapshot.count, 1);
        assert.equal(snapshot.myID, alice.id);
        assert.deepEqual(snapshot.me, alice);
        assert.deepEqual(snapshot.get(alice.id), alice);
        assert.equal(snapshot.get(bob.id), null);
        const members = [];
        snapshot.each(member => members.push(member));
        assert.deepEqual(members, [alice]);

        snapshot.me.info.profile.name = "Edited self";
        snapshot.members.alice.profile.name = "Edited roster";
        assert.equal(channel.members.get(alice.id).info.profile.name, "Alice");
        delete snapshot.members.alice;
        assert.deepEqual(readRoster(source), [alice, bob]);
    });
});

test("a reset during a join prevents another selector from replaying the superseded roster", t => {
    const {source, channel, send} = presence(t);
    t.after(() => source.dispose());
    const first = [];
    source.selectMembers(room).addListener({
        next: members => {
            first.push(members);
            if (members.length === 2) {
                channel.disconnect();
                source.pusher.connection.emit("connecting");
            }
        }
    });
    const second$ = source.selectMembers(room);
    const second = observe(second$);
    const alice = {id: "alice", info: "Alice"};
    const bob = {id: "bob", info: "Bob"};

    send("subscription_succeeded", {presence: {hash: {alice: alice.info}, count: 1}});
    send("member_added", {user_id: bob.id, user_info: bob.info});

    assert.deepEqual(first, [[alice], [alice, bob], []]);
    assert.deepEqual(second.values, [[alice], []]);
    const late = observe(second$);
    assert.deepEqual(late.values, [[]]);

    send("subscription_succeeded", {presence: {hash: {bob: bob.info}, count: 1}});
    assert.deepEqual(first.at(-1), [bob]);
    assert.deepEqual(second.values.at(-1), [bob]);
    assert.deepEqual(late.values, [[], [bob]]);
});

test("resubscription during a reset supersedes the empty roster for later selectors", t => {
    const {source, channel, send} = presence(t);
    t.after(() => source.dispose());
    source.selectMembers(room).addListener({
        next: members => {
            if (members.length === 0) {
                send("subscription_succeeded", {presence: {hash: {bob: "Bob"}, count: 1}});
            }
        }
    });
    const second = observe(source.selectMembers(room));
    send("subscription_succeeded", {presence: {hash: {alice: "Alice"}, count: 1}});

    channel.disconnect();
    source.pusher.connection.emit("connecting");

    assert.deepEqual(second.values, [[{id: "alice", info: "Alice"}], [{id: "bob", info: "Bob"}]]);
});

test("a roster reset callback immediately reads the empty roster of another channel", () => {
    const a = presenceChannel({alice: "Alice"});
    const b = presenceChannel({bob: "Bob"});
    const source = sourceFor({"presence-a": a, "presence-b": b});
    const members$ = source.selectMembers("presence-b");
    const replays = [];
    source.selectMembers("presence-a").addListener({
        next: members => {
            if (!members.length) replays.push(...observe(members$.take(1)).values);
        }
    });
    const roster = observe(members$);

    a.subscribed = false;
    b.subscribed = false;
    source.pusher.connection.emit("connecting");

    assert.deepEqual(replays, [[]]);
    assert.deepEqual(roster.values, [[{id: "bob", info: "Bob"}], []]);
});

test("subscription reset observers see empty rosters before roster notifications", () => {
    const channel = presenceChannel({alice: "Alice"});
    const source = sourceFor({[room]: channel});
    const members$ = source.selectMembers(room);
    const roster = observe(members$);
    const replays = [];
    let joined;
    source.selectSubscriptionState(room).addListener({
        next: state => {
            if (state.status !== "joining") return;
            replays.push(...observe(members$.take(1)).values);
            joined = observe(members$);
        }
    });

    channel.subscribed = false;
    source.pusher.connection.emit("connecting");

    assert.deepEqual(replays, [[]]);
    assert.deepEqual(joined.values, [[]]);
    assert.deepEqual(roster.values, [[{id: "alice", info: "Alice"}], []]);
});

test("resetting one roster preserves a synchronous resubscription on another channel", () => {
    const a = presenceChannel({alice: "Alice"});
    const b = presenceChannel({bob: "Bob"});
    const source = sourceFor({"presence-a": a, "presence-b": b});
    source.selectMembers("presence-a").addListener({
        next: members => {
            if (members.length === 0) {
                b.members.members = {carol: "Carol"};
                b.subscribed = true;
                b.emit(SUBSCRIPTION_SUCCEEDED, b.members);
            }
        }
    });
    const members$ = source.selectMembers("presence-b");
    const roster = observe(members$);

    a.subscribed = false;
    b.subscribed = false;
    source.pusher.connection.emit("connecting");

    const replacement = [{id: "carol", info: "Carol"}];
    assert.deepEqual(roster.values, [[{id: "bob", info: "Bob"}], replacement]);
    assert.deepEqual(observe(members$).values, [replacement]);
});

["success", "roster"].forEach(first => {
    test(`resubscription success replays the ready roster with ${first} registered first`, t => {
        const {source, channel, send} = presence(t);
        t.after(() => source.dispose());
        const members$ = source.selectMembers(room);
        const snapshots = [];
        const watchSuccess = () => source.select(room, SUBSCRIPTION_SUCCEEDED).addListener({
            next: () => {
                const state = observe(source.selectSubscriptionState(room).take(1)).values;
                const roster = observe(members$.take(1)).values;
                snapshots.push({state, roster});
            }
        });
        if (first === "success") watchSuccess();
        observe(members$);
        if (first === "roster") watchSuccess();

        send("subscription_succeeded", {presence: {hash: {alice: "Alice"}, count: 1}});
        channel.disconnect();
        source.pusher.connection.emit("connecting");
        send("subscription_succeeded", {presence: {hash: {bob: "Bob"}, count: 1}});

        assert.deepEqual(snapshots, [
            {state: [{status: "ready"}], roster: [[{id: "alice", info: "Alice"}]]},
            {state: [{status: "ready"}], roster: [[{id: "bob", info: "Bob"}]]}
        ]);
    });
});

test("presence readiness follows the updated roster after resubscription", t => {
    const {source, channel, send} = presence(t);
    t.after(() => source.dispose());
    const latestRostersAtReady = [];
    let members;
    source.selectSubscriptionState(room).addListener({
        next: state => {
            if (state.status === "ready") latestRostersAtReady.push(members);
        }
    });
    source.selectMembers(room).addListener({next: roster => { members = roster; }});

    send("subscription_succeeded", {presence: {hash: {alice: "Alice"}, count: 1}});
    channel.disconnect();
    source.pusher.connection.emit("connecting");
    send("subscription_succeeded", {presence: {hash: {bob: "Bob"}, count: 1}});

    assert.deepEqual(latestRostersAtReady, [[{id: "alice", info: "Alice"}], [{id: "bob", info: "Bob"}]]);
});

test("roster emissions detach nested member info from the SDK", t => {
    const {source, channel, send} = presence(t);
    const info = JSON.parse('{"profile":{"name":"Ada","tags":["admin"],"__proto__":{"active":true}}}');
    send("subscription_succeeded", {
        presence: {
            hash: {ada: info, guest: null, anonymous: undefined},
            count: 3
        }
    });
    const expected = [
        {id: "ada", info},
        {id: "guest", info: null},
        {id: "anonymous", info: undefined}
    ];

    const roster = readRoster(source);
    assert.deepEqual(roster, expected);
    roster[0].info.profile.name = "Edited";
    roster[0].info.profile.tags.push("local");
    roster[0].info.profile.__proto__.active = false;

    assert.equal(channel.members.get("ada").info.profile.name, "Ada");
    assert.deepEqual(channel.members.get("ada").info.profile.tags, ["admin"]);
    assert.equal(channel.members.get("ada").info.profile.__proto__.active, true);
    assert.deepEqual(readRoster(source), expected);
});

test("typed and generic membership selectors detach event info and preserve roster updates", t => {
    const {source, channel, send} = presence(t);
    const rosters = [];
    source.selectMembers(room).addListener({next: members => rosters.push(members)});
    send("subscription_succeeded", {presence: {hash: {}, count: 0}});

    const added = [];
    const removed = [];
    source.selectMemberAdded(room).addListener({next: member => added.push(member)});
    source.select(room, "pusher:member_added").addListener({next: member => added.push(member)});
    source.selectMemberRemoved(room).addListener({next: member => removed.push(member)});
    source.select(room, "pusher:member_removed").addListener({next: member => removed.push(member)});

    const info = {profile: {name: "Ada"}};
    send("member_added", {user_id: "ada", user_info: info});
    const expected = {id: "ada", info: {profile: {name: "Ada"}}};
    assert.deepEqual(added, [expected, expected]);
    added[0].info.profile.name = "Typed edit";
    assert.deepEqual(added[1], expected);
    added[1].info.profile.name = "Generic edit";
    assert.deepEqual(channel.members.get("ada"), expected);
    assert.deepEqual(readRoster(source), [expected]);

    send("member_removed", {user_id: "ada"});
    assert.deepEqual(removed, [expected, expected]);
    removed[0].info.profile.name = "Typed removal edit";
    assert.deepEqual(removed[1], expected);
    removed[1].info.profile.name = "Generic removal edit";
    assert.deepEqual(info, expected.info);
    assert.equal(channel.members.get("ada"), null);
    assert.deepEqual(rosters, [[], [expected], []]);
    assert.deepEqual(readRoster(source), []);
});

test("independent selectors reuse an active presence subscription", t => {
    const {source, channel, send} = presence(t);
    const subscribe = t.mock.method(source.pusher, "subscribe");
    observe(source.selectMembers(room));
    send("subscription_succeeded", {presence: {hash: {ada: "Ada"}, count: 1}});
    assert.equal(subscribe.mock.callCount(), 1);

    const selectors = Array.from({length: 2}, () => ({
        payloads: observe(source.select(room, "client-message")).values,
        events: observe(source.selectWithMetadata(room, "client-message")).values,
        rosters: observe(source.selectMembers(room)).values
    }));
    assert.equal(subscribe.mock.callCount(), 1);
    channel.handleEvent({event: "client-message", data: "Hello", user_id: "ada"});
    selectors.forEach(({payloads, events, rosters}) => {
        assert.deepEqual(payloads, ["Hello"]);
        assert.deepEqual(events, [{data: "Hello", metadata: {user_id: "ada"}}]);
        assert.deepEqual(rosters, [[{id: "ada", info: "Ada"}]]);
    });
});

test("nonzero numeric presence IDs match across roster, membership, and client event selectors", t => {
    const {source, channel, send} = presence(t);
    const rosters = observe(source.selectMembers(room)).values;
    const added = observe(source.selectMemberAdded(room)).values;
    const removed = observe(source.selectMemberRemoved(room)).values;
    const addedWithMetadata = observe(source.selectWithMetadata(room, MEMBER_ADDED)).values;
    const messages = observe(source.selectWithMetadata(room, "client-message")).values;

    send("subscription_succeeded", {presence: {hash: {}, count: 0}});
    send("member_added", {user_id: 42, user_info: "Ada"});
    channel.handleEvent({event: "client-message", data: "Hello", user_id: 42});
    channel.handleEvent({event: "client-message", data: "Anonymous"});
    send("member_removed", {user_id: 42});

    const member = {id: "42", info: "Ada"};
    assert.deepEqual(rosters, [[], [member], []]);
    assert.deepEqual(added, [member]);
    assert.deepEqual(removed, [member]);
    assert.deepEqual(addedWithMetadata, [{data: member, metadata: {}}]);
    assert.deepEqual(messages, [
        {data: "Hello", metadata: {user_id: member.id}},
        {data: "Anonymous", metadata: {}}
    ]);
});

[0, "0"].forEach(user_id => {
    test(`pusher-js ${user_id === 0 ? "omits numeric" : "preserves string"} zero in presence sender metadata`, t => {
        const {source, channel, send} = presence(t);
        const rosters = observe(source.selectMembers(room)).values;
        const messages = observe(source.selectWithMetadata(room, "client-message")).values;

        send("subscription_succeeded", {presence: {hash: {}, count: 0}});
        send("member_added", {user_id, user_info: "Ada"});
        channel.handleEvent({event: "client-message", data: "Hello", user_id});

        const member = {id: "0", info: "Ada"};
        assert.deepEqual(rosters, [[], [member]]);
        const metadata = user_id === 0 ? {} : {user_id: member.id};
        assert.deepEqual(messages, [{data: "Hello", metadata}]);
    });
});

test("a member-added listener can edit its payload before a later roster listener runs", t => {
    const {source, send} = presence(t);
    const rosters = [];
    source.selectMemberAdded(room).addListener({
        next: member => {
            member.info.profile.name = "Edited";
        }
    });
    source.selectMembers(room).addListener({next: members => rosters.push(members)});
    send("subscription_succeeded", {presence: {hash: {}, count: 0}});
    send("member_added", {user_id: "ada", user_info: {profile: {name: "Ada"}}});

    assert.deepEqual(rosters, [[], [{id: "ada", info: {profile: {name: "Ada"}}}]]);
});

[MEMBER_ADDED, MEMBER_REMOVED].forEach(eventName => {
    test(`metadata selectors share one binding but isolate ${eventName} member info`, t => {
        const {source, channel, send} = presence(t);
        t.after(() => source.dispose());
        const bind = t.mock.method(channel, "bind");
        const first = observe(source.selectWithMetadata(room, eventName).map(event => {
            event.data.info.profile.name = "Edited";
            return event;
        }));
        const second = observe(source.selectWithMetadata(room, eventName));
        const info = {profile: {name: "Ada"}};
        send("subscription_succeeded", {presence: {hash: {}, count: 0}});
        send("member_added", {user_id: "ada", user_info: info});
        if (eventName === MEMBER_REMOVED) send("member_removed", {user_id: "ada"});

        assert.equal(bind.mock.calls.filter(call => call.arguments[0] === eventName).length, 1);
        assert.equal(first.values[0].data.info.profile.name, "Edited");
        assert.deepEqual(second.values, [{data: {id: "ada", info: {profile: {name: "Ada"}}}, metadata: {}}]);
        assert.equal(info.profile.name, "Ada");
        assert.deepEqual(readRoster(source), eventName === MEMBER_ADDED ? [{id: "ada", info}] : []);
    });
});

test("metadata selectors share one binding but isolate subscription rosters", t => {
    const {source, channel, send} = presence(t);
    t.after(() => source.dispose());
    const bind = t.mock.method(channel, "bind");
    const first = observe(source.selectWithMetadata(room, SUBSCRIPTION_SUCCEEDED).map(({data}) => {
        data.me.info.profile.name = "Edited";
        delete data.members.ada;
        return data;
    }));
    const second = observe(source.selectWithMetadata(room, SUBSCRIPTION_SUCCEEDED));
    channel.members.setMyID("ada");
    send("subscription_succeeded", {presence: {hash: {ada: {profile: {name: "Ada"}}}, count: 1}});

    assert.equal(bind.mock.calls.filter(call => call.arguments[0] === SUBSCRIPTION_SUCCEEDED).length, 1);
    assert.equal(first.values[0].get("ada"), null);
    const ada = {id: "ada", info: {profile: {name: "Ada"}}};
    assert.deepEqual(second.values[0].data.get("ada"), ada);
    assert.deepEqual(second.values[0].data.me, ada);
    assert.deepEqual(channel.members.get("ada"), ada);
    assert.deepEqual(channel.members.me, ada);
});

test("incremental presence updates preserve the roster prototype and selector subscriptions", t => {
    const {source, channel, send} = presence(t);
    t.after(() => source.dispose());
    const roster = observe(source.selectMembers(room));
    const added = observe(source.selectMemberAdded(room));
    const removed = observe(source.selectMemberRemoved(room));
    const withMetadata = observe(source.selectWithMetadata(room, MEMBER_ADDED));

    const hash = {};
    send("subscription_succeeded", {presence: {hash, count: 0}});
    const prototype = Object.getPrototypeOf(hash);
    channel.emit(MEMBER_ADDED, null);
    channel.emit(MEMBER_REMOVED, {info: "Missing ID"});
    assert.deepEqual(added.values, []);
    assert.deepEqual(removed.values, []);
    assert.deepEqual(withMetadata.values, []);

    const member = {id: "__proto__", info: {name: "Ada"}};
    send("member_added", {user_id: member.id, user_info: member.info});
    assert.equal(Object.getPrototypeOf(channel.members.members), prototype);
    assert.equal(Object.hasOwn(channel.members.members, member.id), true);
    assert.equal(channel.members.count, 1);
    assert.deepEqual(roster.values.at(-1), [member]);
    assert.deepEqual(added.values, [member]);
    assert.deepEqual(withMetadata.values, [{data: member, metadata: {}}]);

    send("member_removed", {user_id: member.id});
    assert.equal(Object.getPrototypeOf(channel.members.members), prototype);
    assert.equal(Object.hasOwn(channel.members.members, member.id), false);
    assert.equal(channel.members.count, 0);
    assert.deepEqual(roster.values.at(-1), []);
    assert.deepEqual(removed.values, [member]);
});
