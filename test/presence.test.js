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

function createConnection() {
    const events = new EventEmitter();
    return {
        bind: events.on.bind(events),
        unbind: events.off.bind(events),
        emit: events.emit.bind(events),
    };
}
