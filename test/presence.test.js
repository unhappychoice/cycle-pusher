const assert = require("node:assert/strict");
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
        connection: { bind() {} },
        subscribe: () => channel,
        channels: {add: () => channel},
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
        connection: {bind() {}},
        unsubscribe() {},
        channels: {add: () => channel},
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
