const assert = require('node:assert/strict');
const {test} = require('node:test');
const Pusher = require('pusher-js');
const {MainPusherSource} = require('../dist/MainPusherSource');

const room = 'presence-room';

function presence(t) {
    t.mock.method(Pusher.prototype, 'connect', () => {});
    const pusher = new Pusher('test-key', {cluster: 'eu'});
    const channel = pusher.subscribe(room);
    const source = new MainPusherSource(pusher);
    const send = (event, data) => channel.handleEvent({
        event: `pusher_internal:${event}`,
        data,
    });

    return {source, channel, send};
}

function readRoster(source) {
    let roster;
    const listener = {next: members => { roster = members; }};
    const stream = source.selectMembers(room);
    stream.addListener(listener);
    stream.removeListener(listener);
    return roster;
}

test('roster emissions detach nested member info from the SDK', t => {
    const {source, channel, send} = presence(t);
    const info = JSON.parse('{"profile":{"name":"Ada","tags":["admin"],"__proto__":{"active":true}}}');
    send('subscription_succeeded', {presence: {
        hash: {ada: info, guest: null, anonymous: undefined},
        count: 3,
    }});
    const expected = [{id: 'ada', info}, {id: 'guest', info: null}, {id: 'anonymous', info: undefined}];

    const roster = readRoster(source);
    assert.deepEqual(roster, expected);
    roster[0].info.profile.name = 'Edited';
    roster[0].info.profile.tags.push('local');
    roster[0].info.profile.__proto__.active = false;

    assert.equal(channel.members.get('ada').info.profile.name, 'Ada');
    assert.deepEqual(channel.members.get('ada').info.profile.tags, ['admin']);
    assert.equal(channel.members.get('ada').info.profile.__proto__.active, true);
    assert.deepEqual(readRoster(source), expected);
});

test('typed and generic membership selectors detach event info and preserve roster updates', t => {
    const {source, channel, send} = presence(t);
    const rosters = [];
    source.selectMembers(room).addListener({next: members => rosters.push(members)});
    send('subscription_succeeded', {presence: {hash: {}, count: 0}});

    const added = [];
    const removed = [];
    source.selectMemberAdded(room).addListener({next: member => added.push(member)});
    source.select(room, 'pusher:member_added').addListener({next: member => added.push(member)});
    source.selectMemberRemoved(room).addListener({next: member => removed.push(member)});
    source.select(room, 'pusher:member_removed').addListener({next: member => removed.push(member)});

    const info = {profile: {name: 'Ada'}};
    send('member_added', {user_id: 'ada', user_info: info});
    const expected = {id: 'ada', info: {profile: {name: 'Ada'}}};
    assert.deepEqual(added, [expected, expected]);
    added[0].info.profile.name = 'Typed edit';
    assert.deepEqual(added[1], expected);
    added[1].info.profile.name = 'Generic edit';
    assert.deepEqual(channel.members.get('ada'), expected);
    assert.deepEqual(readRoster(source), [expected]);

    send('member_removed', {user_id: 'ada'});
    assert.deepEqual(removed, [expected, expected]);
    removed[0].info.profile.name = 'Typed removal edit';
    assert.deepEqual(removed[1], expected);
    removed[1].info.profile.name = 'Generic removal edit';
    assert.deepEqual(info, expected.info);
    assert.equal(channel.members.get('ada'), null);
    assert.deepEqual(rosters, [[], [expected], []]);
    assert.deepEqual(readRoster(source), []);
});
