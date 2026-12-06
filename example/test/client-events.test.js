const assert = require('node:assert/strict');
const test = require('node:test');
const {EventEmitter} = require('node:events');
const {setImmediate: flushStreams} = require('node:timers/promises');
const {runInNewContext} = require('node:vm');
const {buildSync} = require('esbuild');
global.window = {};
const DOM = require('@cycle/dom');
delete global.window;
const Stream = require('xstream').default;

test('keeps sending disabled after denied authorization and delivers events after subscription', async () => {
    const clients = [];
    class FakePusher {
        config = {};
        static instances = [];
        static isReady = true;
        connectionEvents = new EventEmitter();
        connection = {
            state: 'connecting',
            bind: this.connectionEvents.on.bind(this.connectionEvents),
            unbind: this.connectionEvents.off.bind(this.connectionEvents)
        };

        constructor() {
            FakePusher.instances.push(this);
        }

        connect() {
            this.connection.state = 'connected';
            this.connectionEvents.emit('state_change', {current: this.connection.state});
        }

        disconnect() {
            this.subscribed = false;
            this.connection.state = 'disconnected';
            this.connectionEvents.emit('state_change', {current: this.connection.state});
        }
        channels = {add: channelName => this.addChannel(channelName)};

        subscribe(channelName) {
            const channel = this.channels.add(channelName);
            if (!clients.includes(this)) clients.push(this);
            return channel;
        }

        addChannel(channelName) {
            assert.equal(channelName, 'private-channel1');
            if (this.subscription) return this.subscription;
            this.subscription = {
                bind_global: listener => { this.receive = listener; },
                unbind_global: listener => {
                    if (this.receive === listener) this.receive = undefined;
                },
                trigger: (eventName, data) => {
                    assert.ok(this.subscribed);
                    assert.equal(eventName, 'client-event1');
                    clients.filter(client => client !== this && client.subscribed)
                        .forEach(client => client.receive(eventName, data));
                }
            };
            return this.subscription;
        }

        allChannels() {
            return this.subscription ? [this.subscription] : [];
        }

        channel() {
            return this.subscription;
        }

        confirmSubscription() {
            this.subscribed = true;
            this.receive('pusher:subscription_succeeded', {});
        }
    }

    const [{text: bundle}] = buildSync({
        entryPoints: ['src/index.ts'],
        bundle: true,
        write: false,
        platform: 'node',
        external: ['@cycle/dom', '@cycle/run', 'pusher-js', 'xstream']
    }).outputFiles;

    const startClient = () => {
        const clicks = Stream.create();
        let view;
        let dispose;
        runInNewContext(bundle, {
            require(name) {
                if (name === 'pusher-js') return FakePusher;
                if (name === '@cycle/run') {
                    return {run: (main, drivers) => { dispose = require(name).run(main, drivers); }};
                }
                if (name === '@cycle/dom') {
                    return {...DOM, makeDOMDriver: () => vdom$ => {
                        vdom$.addListener({next: node => { view = node; }});
                        return {select: () => ({events: () => clicks})};
                    }};
                }
                return require(name);
            }
        });
        return {
            click: () => clicks.shamefullySendNext({}),
            disabled: () => view.children[0].data.props.disabled,
            message: () => view.children[1].text,
            status: () => view.children[2].text,
            dispose
        };
    };

    const receiver = startClient();
    const sender = startClient();
    try {
        const waiting = 'Waiting for a message from another client';
        await flushStreams();
        assert.equal(sender.status(), 'Connection: connecting');
        clients[1].connect();
        await flushStreams();
        assert.equal(sender.status(), 'Connection: connected');
        clients[0].confirmSubscription();
        await flushStreams();
        assert.equal(sender.disabled(), true);
        clients[1].receive('pusher:subscription_error', {type: 'AuthError', status: 403});
        await flushStreams();
        assert.equal(sender.disabled(), true);
        sender.click();
        await flushStreams();
        assert.equal(receiver.message(), waiting);

        clients[1].confirmSubscription();
        await flushStreams();
        assert.equal(sender.disabled(), false);
        assert.equal(receiver.disabled(), false);
        assert.equal(receiver.message(), waiting);

        sender.click();
        await flushStreams();
        assert.equal(receiver.message(), '{"key":"value"}');
        assert.equal(sender.message(), waiting);
    } finally {
        sender.dispose();
        receiver.dispose();
    }

    await Promise.resolve();
    assert.deepEqual(FakePusher.instances, []);
    clients.forEach(client => {
        assert.equal(client.connection.state, 'disconnected');
        assert.equal(client.receive, undefined);
        assert.deepEqual(client.connectionEvents.eventNames(), []);
    });
});
