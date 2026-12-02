const assert = require("node:assert/strict");
const {EventEmitter} = require("node:events");
const {test} = require("node:test");
const {MainPusherSource} = require("../dist/MainPusherSource");

test("selectMembers replays the latest roster to a later listener", () => {
    const alice = { id: "alice", info: { name: "Alice" } };
    const bob = { id: "bob", info: { name: "Bob" } };
    let emit;
    const channel = {
        subscribed: true,
        members: { members: { alice: alice.info } },
        bind_global: listener => { emit = listener; },
    };
    const source = new MainPusherSource({
        connection: createConnection(),
        subscribe: () => channel,
        channel: () => channel,
    });
    const members$ = source.selectMembers("presence-room");
    const first = [];
    const second = [];

    members$.addListener({ next: roster => first.push(roster) });
    assert.deepEqual(first, [[alice]]);

    channel.members.members.bob = bob.info;
    emit("pusher:member_added", bob);
    members$.addListener({ next: roster => second.push(roster) });
    assert.deepEqual(second, [[alice, bob]]);

    delete channel.members.members.alice;
    emit("pusher:member_removed", alice);
    assert.deepEqual(first, [[alice], [alice, bob], [bob]]);
    assert.deepEqual(second, [[alice, bob], [bob]]);
});

["connecting", "disconnected"].forEach(state => {
    test(`selectMembers invalidates the roster when Pusher emits ${state}`, () => {
        const alice = {id: "alice", info: {name: "Alice"}};
        const bob = {id: "bob", info: {name: "Bob"}};
        const connection = createConnection();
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
            subscribe: () => channel,
            channel: () => channel,
        });
        const members$ = source.selectMembers("presence-room");
        const first = [];
        const second = [];

        members$.addListener({next: roster => first.push(roster)});
        assert.deepEqual(first, [[alice]]);

        connection.emit(state);
        assert.deepEqual(first, [[alice], []]);
        members$.addListener({next: roster => second.push(roster)});
        assert.deepEqual(second, [[]]);

        channel.members.members = {bob: bob.info};
        channel.subscribed = true;
        emit("pusher:subscription_succeeded", channel.members);
        assert.deepEqual(first, [[alice], [], [bob]]);
        assert.deepEqual(second, [[], [bob]]);
    });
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
        connection: createConnection(),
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

function createConnection() {
    const events = new EventEmitter();
    return {
        bind: events.on.bind(events),
        unbind: events.off.bind(events),
        emit: events.emit.bind(events),
    };
}
