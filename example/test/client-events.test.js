const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const test = require('node:test');
const {setImmediate: flushStreams} = require('node:timers/promises');
const {runInNewContext} = require('node:vm');
const {buildSync} = require('esbuild');
global.window = {};
const DOM = require('@cycle/dom');
delete global.window;
const Stream = require('xstream').default;

test('sends to another client only after authorization and while subscribed', async () => {
    const clients = [];
    class FakePusher {
        config = {};
        static instances = [];
        static isReady = true;
        connectionEvents = new EventEmitter();
        connection = {
            state: 'connecting',
            connection: {bind() {}, unbind() {}, close() {}},
            bind: this.connectionEvents.on.bind(this.connectionEvents),
            unbind: this.connectionEvents.off.bind(this.connectionEvents)
        };
        sendAttempts = 0;
        deliveries = 0;

        constructor() {
            FakePusher.instances.push(this);
        }

        disconnect() {
            this.setConnectionState('disconnected');
        }

        setConnectionState(state) {
            if (this.subscription && (state === 'connecting' || state === 'disconnected')) {
                this.subscription.subscribed = false;
            }
            const previous = this.connection.state;
            this.connection.state = state;
            this.connectionEvents.emit('state_change', {previous, current: state});
            this.connectionEvents.emit(state);
        }
        channels = {
            add: channelName => this.addChannel(channelName),
            remove: () => {
                this.subscription = undefined;
            }
        };

        subscribe(channelName) {
            const channel = this.channels.add(channelName);
            if (!clients.includes(this)) clients.push(this);
            return channel;
        }

        addChannel(channelName) {
            assert.equal(channelName, 'private-channel1');
            if (this.subscription) return this.subscription;
            this.subscription = {
                name: channelName,
                bind_global: listener => {
                    this.receive = listener;
                },
                unbind_global: listener => {
                    if (this.receive === listener) this.receive = undefined;
                },
                trigger: (eventName, data) => {
                    this.sendAttempts++;
                    assert.ok(this.subscription.subscribed);
                    assert.equal(eventName, 'client-event1');
                    clients
                        .filter(client => client !== this && client.subscription.subscribed)
                        .forEach(client => {
                            client.deliveries++;
                            client.receive(eventName, data);
                        });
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
            this.setConnectionState('connected');
            this.subscription.subscribed = true;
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
            setTimeout,
            clearTimeout,
            require(name) {
                if (name === 'pusher-js') return FakePusher;
                if (name === '@cycle/run') {
                    return {
                        run: (main, drivers) => {
                            dispose = require(name).run(main, drivers);
                        }
                    };
                }
                if (name === '@cycle/dom') {
                    return {
                        ...DOM,
                        makeDOMDriver: () => vdom$ => {
                            vdom$.addListener({
                                next: node => {
                                    view = node;
                                }
                            });
                            return {select: () => ({events: () => clicks})};
                        }
                    };
                }
                return require(name);
            }
        });
        return {
            click: () => clicks.shamefullySendNext({}),
            disabled: () => view.children[0].data.props.disabled,
            message: () => view.children[1].text,
            status: () => view.children[2].text,
            subscriptionStatus: () => view.children[3].text,
            dispose
        };
    };

    const receiver = startClient();
    const sender = startClient();
    try {
        const waiting = 'Waiting for a message from another client';
        const [receivingClient, sendingClient] = clients;
        await flushStreams();
        assert.equal(sender.status(), 'Connection: connecting');
        assert.equal(sender.subscriptionStatus(), 'Subscription: joining');
        receivingClient.setConnectionState('connected');
        sendingClient.setConnectionState('connected');
        receivingClient.confirmSubscription();
        await flushStreams();
        assert.equal(sender.status(), 'Connection: connected');
        assert.equal(sender.disabled(), true);
        sendingClient.receive('pusher:subscription_error', {type: 'AuthError', status: 403});
        await flushStreams();
        assert.equal(sender.subscriptionStatus(), 'Subscription: failed');
        assert.equal(sender.disabled(), true);
        sender.click();
        await flushStreams();
        assert.equal(receiver.message(), waiting);
        assert.equal(sendingClient.sendAttempts, 0);

        sendingClient.confirmSubscription();
        await flushStreams();
        assert.equal(sender.disabled(), false);
        assert.equal(sender.subscriptionStatus(), 'Subscription: ready');
        assert.equal(receiver.disabled(), false);
        assert.equal(receiver.message(), waiting);

        sender.click();
        await flushStreams();
        assert.equal(receiver.message(), '{"key":"value"}');
        assert.equal(sender.message(), waiting);
        assert.equal(receivingClient.deliveries, 1);

        sendingClient.setConnectionState('connecting');
        sender.click();
        await flushStreams();
        assert.equal(sender.disabled(), true);
        assert.equal(sender.status(), 'Connection: connecting');
        assert.equal(sender.subscriptionStatus(), 'Subscription: joining');
        assert.equal(receiver.disabled(), false);
        assert.equal(sendingClient.sendAttempts, 1);

        sendingClient.setConnectionState('connected');
        await flushStreams();
        assert.equal(sender.status(), 'Connection: connected');
        assert.equal(sender.disabled(), true);
        sender.click();
        await flushStreams();
        assert.equal(sendingClient.sendAttempts, 1);
        assert.equal(receivingClient.deliveries, 1);

        sendingClient.confirmSubscription();
        await flushStreams();
        assert.equal(sender.disabled(), false);
        assert.equal(sender.subscriptionStatus(), 'Subscription: ready');
        assert.equal(sendingClient.sendAttempts, 1);
        sender.click();
        await flushStreams();
        assert.equal(sendingClient.sendAttempts, 2);
        assert.equal(receivingClient.deliveries, 2);
        assert.equal(receiver.message(), '{"key":"value"}');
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
