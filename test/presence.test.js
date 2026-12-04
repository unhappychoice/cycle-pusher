const assert = require("node:assert/strict");
const {EventEmitter} = require("node:events");
const {test} = require("node:test");
const Pusher = require("pusher-js");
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
