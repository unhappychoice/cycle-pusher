const assert = require('node:assert/strict');
const {test} = require('node:test');
const {MainPusherSource} = require('../dist/MainPusherSource');

for (const [selector, channelName] of [
  ['selectMembers', 'public-room'],
  ['selectMembers', 'private-room'],
  ['selectMemberAdded', 'public-room'],
  ['selectMemberAdded', 'private-room'],
  ['selectMemberRemoved', 'public-room'],
  ['selectMemberRemoved', 'private-room'],
]) {
  test(`${selector} rejects ${channelName} before accessing Pusher`, (t) => {
    const pusher = {
      connection: {state: 'connecting', bind() {}},
      subscribe: t.mock.fn(),
      channel: t.mock.fn(),
    };
    const source = new MainPusherSource(pusher);

    assert.throws(
      () => source[selector](channelName),
      {message: `Cannot select members of "${channelName}". A presence channel is required.`},
    );
    assert.equal(pusher.subscribe.mock.callCount(), 0);
    assert.equal(pusher.channel.mock.callCount(), 0);
  });
}

for (const subscribed of [false, true]) {
  const subscriptionState = subscribed ? 'already subscribed' : 'newly subscribed';
  test(`selectMembers emits the initial roster and updates when a presence channel is ${subscriptionState}`, (t) => {
    let emit;
    const channel = {
      subscribed,
      members: {members: {alice: {name: 'Alice'}}},
      bind_global: (callback) => { emit = callback; },
    };
    const pusher = {
      connection: {state: 'connected', bind() {}},
      channels: {add: () => channel},
      subscribe: t.mock.fn(() => channel),
      channel: () => channel,
    };
    const source = new MainPusherSource(pusher);
    const rosters = [];
    const subscription = source.selectMembers('presence-room').subscribe({
      next: (roster) => rosters.push(roster),
    });
    t.after(() => subscription.unsubscribe());

    assert.equal(pusher.subscribe.mock.callCount(), 1);
    assert.deepEqual(pusher.subscribe.mock.calls[0].arguments, ['presence-room']);
    if (!subscribed) {
      assert.deepEqual(rosters, []);
      channel.subscribed = true;
      emit('pusher:subscription_succeeded');
    }
    assert.equal(rosters.length, 1);

    channel.members.members.bob = {name: 'Bob'};
    emit('pusher:member_added');
    delete channel.members.members.alice;
    emit('pusher:member_removed');

    const alice = {id: 'alice', info: {name: 'Alice'}};
    const bob = {id: 'bob', info: {name: 'Bob'}};
    assert.deepEqual(rosters, [[alice], [alice, bob], [bob]]);
  });
}
