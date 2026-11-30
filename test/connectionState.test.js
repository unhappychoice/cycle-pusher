const assert = require('node:assert/strict');
const {setTimeout} = require('node:timers/promises');
const {test} = require('node:test');
const {MainPusherSource} = require('../dist/MainPusherSource');

test('connection state shares a lazy binding, replays the latest state, and refreshes after teardown', async (t) => {
    const handlers = new Set();
    const connection = {
        state: 'initialized',
        bind: t.mock.fn((event, handler) => handlers.add(handler)),
        unbind: t.mock.fn((event, handler) => handlers.delete(handler))
    };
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
    assert.equal(connection.bind.mock.callCount(), 0);
    changeState('connecting');

    const firstStates = [];
    const first = state$.subscribe({next: state => firstStates.push(state)});
    assert.deepEqual(firstStates, ['connecting']);
    assert.equal(connection.bind.mock.calls[0].arguments[0], 'state_change');
    changeState('connected');

    const secondStates = [];
    const second = nested.connectionState().subscribe({next: state => secondStates.push(state)});
    assert.deepEqual(secondStates, ['connected']);
    assert.equal(connection.bind.mock.callCount(), 1);

    first.unsubscribe();
    await setTimeout(0);
    assert.equal(connection.unbind.mock.callCount(), 0);
    changeState('unavailable');
    assert.deepEqual(firstStates, ['connecting', 'connected']);
    assert.deepEqual(secondStates, ['connected', 'unavailable']);

    second.unsubscribe();
    await setTimeout(0);
    assert.equal(connection.unbind.mock.callCount(), 1);
    assert.deepEqual(connection.unbind.mock.calls[0].arguments, connection.bind.mock.calls[0].arguments);
    assert.equal(handlers.size, 0);

    changeState('disconnected');
    const restartedStates = [];
    const restarted = state$.subscribe({next: state => restartedStates.push(state)});
    assert.deepEqual(restartedStates, ['disconnected']);
    assert.equal(connection.bind.mock.callCount(), 2);
    restarted.unsubscribe();
});
