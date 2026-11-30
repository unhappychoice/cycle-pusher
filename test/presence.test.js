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
        emit(event) {
            emit(event);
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

test("independent presence selectors share one conversion per join and leave", () => {
    const roster = {alice: "Alice"};
    const channel = presenceChannel(roster, false);
    const source = sourceFor({"presence-room": channel});
    const first = observe(source.selectMembers("presence-room"));
    assert.deepEqual(first.values, []);

    channel.subscribed = true;
    channel.emit(SUBSCRIPTION_SUCCEEDED);
    const second = observe(source.selectMembers("presence-room"));
    const alice = {id: "alice", info: "Alice"};
    const bob = {id: "bob", info: "Bob"};
    assert.deepEqual(second.values, [[alice]]);
    assert.equal(channel.enumerations, 1);

    roster.bob = "Bob";
    channel.emit(MEMBER_ADDED);
    assert.equal(channel.enumerations, 2);
    assert.deepEqual(first.values[1], [alice, bob]);
    assert.deepEqual(second.values[1], [alice, bob]);

    delete roster.alice;
    channel.emit(MEMBER_REMOVED);
    assert.equal(channel.enumerations, 3);
    assert.deepEqual(first.values[2], [bob]);
    assert.deepEqual(second.values[2], [bob]);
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
