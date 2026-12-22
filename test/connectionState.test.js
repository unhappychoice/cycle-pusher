const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {setTimeout} = require('node:timers/promises');
const {test} = require('node:test');
const {MainPusherSource} = require('../dist/MainPusherSource');

test('connection state shares a lazy binding, replays the latest state, and refreshes after teardown', async (t) => {
    const handlers = new Set();
    const connection = {
        state: 'initialized',
        bind: t.mock.fn((event, handler) => {
            if (event === 'state_change') handlers.add(handler);
        }),
        unbind: t.mock.fn((event, handler) => {
            if (event === 'state_change') handlers.delete(handler);
        })
    };
    const stateCalls = method => method.mock.calls.filter(({arguments: [event]}) => event === 'state_change');
    const changeState = current => {
        const previous = connection.state;
        connection.state = current;
        handlers.forEach(handler => handler({previous, current}));
    };
    const source = new MainPusherSource({connection});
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
    await setTimeout(0);
    assert.equal(stateCalls(connection.unbind).length, 0);
    changeState('unavailable');
    assert.deepEqual(firstStates, ['connecting', 'connected']);
    assert.deepEqual(secondStates, ['connected', 'unavailable']);

    second.unsubscribe();
    await setTimeout(0);
    assert.equal(stateCalls(connection.unbind).length, 1);
    assert.deepEqual(stateCalls(connection.unbind)[0].arguments, stateCalls(connection.bind)[0].arguments);
    assert.equal(handlers.size, 0);

    changeState('disconnected');
    const restartedStates = [];
    const restarted = state$.subscribe({next: state => restartedStates.push(state)});
    assert.deepEqual(restartedStates, ['disconnected']);
    assert.equal(stateCalls(connection.bind).length, 2);
    restarted.unsubscribe();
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
