const assert = require('node:assert/strict');
const {test} = require('node:test');
const {run} = require('@cycle/run');
const {MainPusherSource} = require('../../dist/MainPusherSource');

global.window = {};
const {main} = require('../dist/main.cjs');

function createClient() {
    const sent = [];
    const views = [];
    const handlers = new Map();
    const dispose = run(main, {
        DOM: view$ => view$.addListener({next: view => views.push(view)}),
        pusher: payload$ => {
            payload$.addListener({next: payload => sent.push(payload)});
            return new MainPusherSource({
                subscribe: channelName => ({
                    bind_global: handler => handlers.set(channelName, handler)
                })
            });
        }
    });

    function emit(channelName, eventName, data) {
        handlers.get(channelName)?.(eventName, data);
        return new Promise(resolve => setImmediate(resolve));
    }

    return {sent, views, dispose, emit};
}

test('sends once after private subscription and displays a peer client event', async t => {
    const receiver = createClient();
    const sender = createClient();
    t.after(() => {
        sender.dispose();
        receiver.dispose();
    });

    const channelName = 'private-channel1';
    const success = 'pusher:subscription_succeeded';
    const eventName = 'client-event1';
    const data = {key: 'value'};

    await sender.emit(channelName, 'pusher:subscription_error', {status: 403});
    assert.deepEqual(sender.sent, []);

    await receiver.emit(channelName, success, {});
    await sender.emit(channelName, success, {});
    await sender.emit(channelName, success, {});
    assert.deepEqual(sender.sent, [{channelName, eventName, data}]);

    await receiver.emit(channelName, 'event1', data);
    assert.notEqual(receiver.views.at(-1).sel, 'div.pusher-event');

    const payload = sender.sent[0];
    await receiver.emit(payload.channelName, payload.eventName, payload.data);
    assert.equal(receiver.views.at(-1).sel, 'div.pusher-event');
    assert.equal(receiver.views.at(-1).text, JSON.stringify(data));
});
