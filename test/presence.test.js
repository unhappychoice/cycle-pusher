const assert = require("node:assert/strict");
const {test} = require("node:test");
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
        get enumerations() {
            return enumerations;
        },
        emit(event, data) {
            emit(event, data);
        }
    };
}

function sourceFor(channels) {
    return new MainPusherSource({
        subscribe: name => channels[name],
        channel: name => channels[name]
    });
}

function observe(stream) {
    const values = [];
    const subscription = stream.subscribe({next: value => values.push(value)});
    return {values, unsubscribe: () => subscription.unsubscribe()};
}

test("independent presence selectors share one conversion per join and leave", (t) => {
    const roster = {alice: "Alice"};
    const channel = presenceChannel(roster, false);
    const source = sourceFor({"presence-room": channel});
    const subscribe = t.mock.method(source.pusher, "subscribe");
    const bindGlobal = t.mock.method(channel, "bind_global");
    const first = observe(source.selectMembers("presence-room"));
    assert.deepEqual(first.values, []);

    channel.subscribed = true;
    channel.emit(SUBSCRIPTION_SUCCEEDED);
    const second = observe(source.selectMembers("presence-room"));
    assert.equal(subscribe.mock.callCount(), 2);
    assert.equal(bindGlobal.mock.callCount(), 1);
    const alice = {id: "alice", info: "Alice"};
    const bob = {id: "bob", info: "Bob"};
    assert.deepEqual(second.values, [[alice]]);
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

    delete roster.alice;
    channel.emit(MEMBER_REMOVED);
    assert.equal(channel.enumerations, 3);
    assert.deepEqual(first.values[2], [bob]);
    assert.deepEqual(second.values[2], [bob]);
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
    const channel = presenceChannel({alice: "Alice"});
    const source = sourceFor({"presence-room": channel});
    const first$ = source.selectMembers("presence-room");
    const second$ = source.selectMembers("presence-room");

    first$.subscribe({next: members => {
        members[0].id = "changed";
        members[0].info = "Changed";
        members.pop();
    }});
    const second = observe(second$);

    channel.emit(MEMBER_ADDED);
    const snapshot = [{id: "alice", info: "Alice"}];
    assert.deepEqual(second.values, [snapshot, snapshot]);
    assert.deepEqual(observe(source.selectMembers("presence-room")).values, [snapshot]);
    assert.equal(channel.enumerations, 2);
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

test("a presence selector reads the current roster after all listeners stop", async () => {
    const roster = {alice: "Alice"};
    const channel = presenceChannel(roster);
    const source = sourceFor({"presence-room": channel});
    const selector = source.selectMembers("presence-room");
    observe(selector).unsubscribe();
    await new Promise(resolve => setTimeout(resolve, 0));

    delete roster.alice;
    channel.emit(MEMBER_REMOVED);
    assert.deepEqual(observe(selector).values, [[]]);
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

test("isolated selectMembers reads the roster from its scoped presence channel", (t) => {
    const alice = { id: "alice", info: { name: "Alice" } };
    const channelName = "presence-room1.members";
    const channel = {
        subscribed: true,
        members: { members: { alice: alice.info } },
        bind_global: () => {},
    };
    const source = new MainPusherSource({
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
        subscribe: name => ({
            bind_global: listener => receive.set(name, listener),
        }),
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
