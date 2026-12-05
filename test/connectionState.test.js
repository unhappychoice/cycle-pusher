const assert = require('node:assert/strict');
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
