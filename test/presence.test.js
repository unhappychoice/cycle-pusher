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
        channels: { add: () => channel },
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
