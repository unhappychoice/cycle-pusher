const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {test} = require('node:test');
const {MainPusherSource} = require('../dist/MainPusherSource');

function setup(t) {
    const events = new EventEmitter();
    const connection = {
        state: 'initialized',
        bind: t.mock.fn(events.on.bind(events)),
        unbind: t.mock.fn(events.off.bind(events))
    };
    const stateCalls = method => method.mock.calls.filter(({arguments: [event]}) => event === 'state_change');
    const changeState = current => {
        const previous = connection.state;
        connection.state = current;
        events.emit('state_change', {previous, current});
        events.emit(current);
    };
    const source = new MainPusherSource({connection, disconnect: t.mock.fn(), allChannels: () => []});
    return {source, connection, events, changeState, stateCalls};
}

test('connection state shares a lazy binding, replays the latest state, and refreshes after teardown', t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const {source, connection, events, changeState, stateCalls} = setup(t);
    const isolated = source.isolateSource(source, 'outer');
    const nested = isolated.isolateSource(isolated, 'inner');
    const state$ = source.connectionState();

    assert.equal(nested.connectionState(), state$);
    assert.equal(stateCalls(connection.bind).length, 0);
    changeState('connecting');

    const firstStates = [];
    const first = state$.subscribe({next: state => firstStates.push(state)});
    assert.deepEqual(firstStates, ['connecting']);
    assert.equal(stateCalls(connection.bind).length, 1);
    changeState('connected');

    const secondStates = [];
    const second = nested.connectionState().subscribe({next: state => secondStates.push(state)});
    assert.deepEqual(secondStates, ['connected']);
    assert.equal(stateCalls(connection.bind).length, 1);

    first.unsubscribe();
    t.mock.timers.tick(0);
    assert.equal(stateCalls(connection.unbind).length, 0);
    changeState('unavailable');
    assert.deepEqual(firstStates, ['connecting', 'connected']);
    assert.deepEqual(secondStates, ['connected', 'unavailable']);

    second.unsubscribe();
    t.mock.timers.tick(0);
    assert.equal(stateCalls(connection.unbind).length, 1);
    assert.deepEqual(stateCalls(connection.unbind)[0].arguments, stateCalls(connection.bind)[0].arguments);
    assert.equal(events.listenerCount('state_change'), 0);

    changeState('disconnected');
    const restartedStates = [];
    const restarted = state$.subscribe({next: state => restartedStates.push(state)});
    assert.deepEqual(restartedStates, ['disconnected']);
    assert.equal(stateCalls(connection.bind).length, 2);
    restarted.unsubscribe();
});

test('resubscribing before teardown keeps the connection binding and replays the latest state', t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const {source, connection, changeState, stateCalls} = setup(t);
    const state$ = source.connectionState();
    const first = state$.subscribe({});
    first.unsubscribe();
    changeState('connecting');

    const states = [];
    const resumed = state$.subscribe({next: state => states.push(state)});
    t.mock.timers.tick(0);
    changeState('connected');

    assert.deepEqual(states, ['connecting', 'connected']);
    assert.equal(stateCalls(connection.bind).length, 1);
    assert.equal(stateCalls(connection.unbind).length, 0);
    resumed.unsubscribe();
    t.mock.timers.tick(0);
    assert.equal(stateCalls(connection.unbind).length, 1);
});

test('connection observers receive reentrant transitions in order and agree with replay', t => {
    const {source, changeState} = setup(t);
    const state$ = source.connectionState();
    const first = [];
    const second = [];
    const late = [];
    state$.addListener({
        next: state => {
            first.push(state);
            if (state === 'connected') changeState('unavailable');
        }
    });
    state$.addListener({next: state => second.push(state)});

    changeState('connected');
    state$.addListener({next: state => late.push(state)});

    assert.deepEqual(first, ['initialized', 'connected', 'unavailable']);
    assert.deepEqual(second, first);
    assert.deepEqual(late, ['unavailable']);
});

test('a connection observer immediately replays only the latest queued transition', t => {
    const {source, changeState} = setup(t);
    const state$ = source.connectionState();
    const late = [];
    let atReturn;
    state$.addListener({
        next: state => {
            if (state !== 'connected') return;
            changeState('failed');
            changeState('unavailable');
            changeState('failed');
            state$.addListener({next: current => late.push(current)});
            atReturn = late.slice();
        }
    });

    changeState('connected');

    assert.deepEqual(atReturn, ['failed']);
    assert.deepEqual(late, ['failed']);

    changeState('failed');
    assert.deepEqual(late, ['failed', 'failed']);
});

test('disposal during connection delivery cancels queued and unfinished notifications', t => {
    const {source, changeState} = setup(t);
    const state$ = source.connectionState();
    const notifications = [];
    state$.addListener({
        next: state => {
            if (state !== 'connected') return;
            changeState('unavailable');
            source.dispose();
        }
    });
    state$.addListener({
        next: state => notifications.push(state),
        complete: () => notifications.push('complete')
    });

    changeState('connected');

    assert.deepEqual(notifications, ['initialized', 'complete']);
});

for (const current of ['connecting', 'disconnected']) {
    test(`connection state replays ${current} once during channel reset before notifying existing listeners`, () => {
        const connection = new EventEmitter();
        connection.bind = connection.on;
        connection.unbind = connection.off;
        connection.state = 'connected';
        const source = new MainPusherSource({connection});
        const events = [];
        source.connectionState().addListener({next: state => events.push(['existing', state])});
        source.selectChannelResets().addListener({next: () => {
            source.connectionState().addListener({next: state => events.push(['new', state])});
            source.connectionState().take(1).addListener({next: state => events.push(['once', state])});
            events.push(['reset complete']);
        }});

        connection.state = current;
        connection.emit('state_change', {previous: 'connected', current});
        connection.emit(current);
        assert.deepEqual(events, [
            ['existing', 'connected'],
            ['new', current],
            ['once', current],
            ['reset complete'],
            ['existing', current],
        ]);
    });
}

function createConnection() {
    const connection = new EventEmitter();
    connection.bind = connection.on;
    connection.unbind = connection.off;
    connection.state = 'connected';
    const changeState = current => {
        const previous = connection.state;
        connection.state = current;
        connection.emit('state_change', {previous, current});
        connection.emit(current);
    };
    return {connection, changeState};
}

test('a listener joining during a queued reset skips only the transition it replayed', () => {
    const {connection, changeState} = createConnection();
    const source = new MainPusherSource({connection});
    const state$ = source.connectionState();
    const existing = [];
    const during = [];
    state$.addListener({next: state => {
        if (state === 'unavailable') changeState('connecting');
    }});
    state$.addListener({next: state => existing.push(state)});
    source.selectChannelResets().take(1).addListener({next: () => {
        state$.addListener({next: state => during.push(state)});
    }});

    changeState('unavailable');
    assert.deepEqual(existing, ['connected', 'unavailable', 'connecting']);
    assert.deepEqual(during, ['connecting']);

    changeState('connecting');
    assert.deepEqual(during, ['connecting', 'connecting']);
});

test('disconnecting during reset replay supersedes the pending connecting notification', () => {
    const {connection, changeState} = createConnection();
    const source = new MainPusherSource({connection});
    const state$ = source.connectionState();
    const existing = [];
    const during = [];
    const after = [];
    state$.addListener({next: state => existing.push(state)});
    source.selectChannelResets().take(1).addListener({next: () => {
        state$.addListener({next: state => {
            during.push(state);
            if (state === 'connecting' && during.length === 1) changeState('disconnected');
        }});
    }});

    changeState('connecting');
    state$.addListener({next: state => after.push(state)});
    assert.deepEqual(after, ['disconnected']);
    assert.deepEqual(existing, ['connected', 'disconnected']);
    assert.deepEqual(during, ['connecting', 'disconnected']);
});

test('reconnecting during a nested reset publishes only the innermost connecting notification', () => {
    const {connection, changeState} = createConnection();
    const source = new MainPusherSource({connection});
    const state$ = source.connectionState();
    const existing = [];
    const during = [];
    const after = [];
    state$.addListener({next: state => existing.push(state)});
    const transitions = ['disconnected', 'connecting'];
    source.selectChannelResets().addListener({next: () => {
        const next = transitions.shift();
        if (next) changeState(next);
        else state$.addListener({next: state => during.push(state)});
    }});

    changeState('connecting');
    state$.addListener({next: state => after.push(state)});
    assert.deepEqual(existing, ['connected', 'connecting']);
    assert.deepEqual(during, ['connecting']);
    assert.deepEqual(after, ['connecting']);
});

test('disconnecting in a connected listener delivers both transitions in order', () => {
    const {connection, changeState} = createConnection();
    connection.state = 'connecting';
    const states = new MainPusherSource({connection}).connectionState();
    const observed = [];
    states.addListener({next: state => {
        if (state === 'connected') changeState('disconnected');
    }});
    states.addListener({next: state => observed.push(state)});

    changeState('connected');
    assert.deepEqual(observed, ['connecting', 'connected', 'disconnected']);
});
