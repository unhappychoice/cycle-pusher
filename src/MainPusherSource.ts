import Pusher, {Channel, PresenceChannel} from "pusher-js";
import Stream, {InternalListener, InternalProducer, Listener, MemoryStream, Subscription} from "xstream";
import type {ChannelAuthorization} from "./authorization";
import {ChannelResetStream, ConnectionStateStream} from "./connectionStreams";
import {
    ConnectionState,
    EventWithMetadata,
    Member,
    PayloadInput,
    PusherSource,
    SendError,
    SendFailure,
    SubscriptionState
} from "./interfaces";
import {isolatePusherSink, isolatePusherSource} from "./isolation";
import {ListenerCollection} from "./listenerCollection";
import {
    isMember,
    isMemberEvent,
    MEMBER_ADDED,
    MEMBER_REMOVED,
    SUBSCRIPTION_SUCCEEDED,
    protectMemberRoster,
    readMemberEntries,
    snapshotMembers,
    toMember
} from "./members";
import {disposePusherClient} from "./network";
import {PendingSends, SendQueue} from "./pendingSends";
import {SUBSCRIPTION_ERROR, SubscriptionAcknowledgements} from "./subscriptionAcknowledgements";
import {SubscriptionStateStream} from "./subscriptionStateStream";

const UNAVAILABLE_STATES = ["unavailable", "failed", "disconnected"];
const CHANNEL_RESET_STATES: ConnectionState[] = ["connecting", "disconnected"];
const SEND_BATCH_SIZE = 100;
const SUBSCRIPTION_WAIT_MS = 20_000;
const MAX_DEFERRED_SEND_ERRORS = 1000;
const MAX_CANCELLED_CHANNELS = 32;

type SendNotification = SendError | Extract<SendFailure, {reason: "invalid-event-name"}>;

export class MainPusherSource implements PusherSource {
    private connectionState$: MemoryStream<ConnectionState>;
    private readonly pending = new PendingSends();
    private subscriptionTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private draining = new Set<string>();
    private deferredDrains = new SendQueue<string>();
    private remainingSends = SEND_BATCH_SIZE;
    private drainTimer: ReturnType<typeof setTimeout> | undefined;
    private sendErrors = new Map<string, SendErrorStream>();
    private reportingSendError = false;
    private deferredSendErrors = new SendQueue<SendNotification>();
    private remainingFailures = SEND_BATCH_SIZE;
    private sendErrorFlushTimer: ReturnType<typeof setTimeout> | undefined;
    private connectionUnbind = new Set<() => void>();
    private sinkSubscription?: Subscription;
    private channelState: ChannelState = {
        receivers: new Map(),
        memberStreams: new Map(),
        outboundChannels: new Set(),
        cancelledChannels: new Map()
    };
    private readonly channelResets$ = new ChannelResetStream({
        _start: listener => {
            if (this.disposed) listener._c();
        },
        _stop: () => {}
    });
    private disposed = false;
    private acknowledgements = new SubscriptionAcknowledgements(
        (channel, reconnect) => this.recoverSubscription(channel, reconnect),
        channel => this.channelState.cancelledChannels.get(channel)?.(),
        channel => {
            this.updateSubscriptionState(channel.name, {status: "joining"});
            return (
                !this.disposed && channel.subscriptionPending && this.pusher.channel(channel.name) === channel
            );
        }
    );

    constructor(
        private pusher: Pusher,
        private readonly onSendFailure?: (failure: SendFailure) => void,
        private readonly disposeClient: () => void = () => disposePusherClient(pusher),
        private readonly authorization?: ChannelAuthorization
    ) {
        this.connectionState$ = this.observeConnection();
        const stopWatchingTransport = this.watchTransportClosures();
        CHANNEL_RESET_STATES.forEach(state => {
            this.bindConnection(state, () => {
                stopWatchingTransport();
                this.acknowledgements.reset();
                this.clearSubscriptionTimers();
                this.removeCancelledChannels();
                this.resetSubscriptionStates();
                [...this.channelState.memberStreams.values()].forEach(roster => this.publishRoster(roster));
                this.channelResets$.shamefullySendNext(undefined);
            });
        });
        this.bindConnection("connected", () => {
            this.pending.forEachChannel(channelName => this.waitForSubscription(channelName));
        });
        UNAVAILABLE_STATES.forEach(state => {
            this.bindConnection(state, () => this.failPending(state));
        });
    }

    public connectionState(): MemoryStream<ConnectionState> {
        return this.connectionState$;
    }

    /** @internal */
    public attachSink(subscription: Subscription): void {
        this.sinkSubscription = subscription;
    }

    public dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        clearTimeout(this.drainTimer);
        this.deferredDrains.clear();
        this.draining.clear();
        clearTimeout(this.sendErrorFlushTimer);
        this.sendErrorFlushTimer = undefined;
        this.deferredSendErrors.clear();
        this.sinkSubscription?.unsubscribe();
        this.authorization?.dispose();
        this.connectionUnbind.forEach(unbind => unbind());
        this.connectionUnbind.clear();
        this.acknowledgements.reset();
        this.clearSubscriptionTimers();
        this.pending.detachAll();
        const {receivers, memberStreams, outboundChannels, cancelledChannels} = this.channelState;
        const listeners = new Set<Listener<any>>();
        memberStreams.forEach(roster =>
            roster.listeners.snapshot().forEach(listener => listeners.add(listener))
        );
        receivers.forEach(receiver => {
            receiver.unbindGlobal?.();
            receiver.unbindOutbound?.();
            receiver.subscriptionListeners.snapshot().forEach(listener => listeners.add(listener));
            receiver.subscriptionListeners.clear();
            this.collectListeners(receiver.events, listeners);
            this.collectListeners(receiver.metadataEvents, listeners);
        });
        receivers.clear();
        memberStreams.clear();
        outboundChannels.clear();
        cancelledChannels.forEach(cleanup => cleanup());
        this.sendErrors.forEach(({selectors}) =>
            selectors.snapshot().forEach(listener => listeners.add(listener))
        );
        this.sendErrors.clear();
        this.disposeClient();
        this.completeStreams(listeners);
    }

    public selectChannelResets(): Stream<void> {
        return this.channelResets$;
    }

    public selectSubscriptionState(channelName: string): MemoryStream<SubscriptionState> {
        this.requireChannelName(channelName);
        let detach: (() => void) | undefined;
        const producer: InternalProducer<SubscriptionState> = {
            _start: listener => {
                if (this.disposed) return listener._c();
                let receiver: ChannelReceivers;
                try {
                    receiver = this.getReceiver(channelName);
                } catch (error) {
                    listener._e(error);
                    return;
                }
                this.bindGlobal(channelName, receiver);
                const observers = receiver.subscriptionListeners;
                const firstObserver = observers.size === 0;
                const observer: Listener<SubscriptionState> = {
                    next: state => listener._n(state),
                    error: error => listener._e(error),
                    complete: () => {
                        // Cancel xstream's deferred stop before completing a detached stream.
                        stream.addListener({});
                        listener._c();
                    }
                };
                observers.add(observer);
                detach = () => {
                    observers.delete(observer);
                    this.releaseReceiveChannel(channelName);
                };
                observer.next(receiver.subscriptionState);
                if (firstObserver && !this.disposed && receiver.subscriptionState.status === "joining") {
                    this.subscribe(channelName);
                }
            },
            _stop: () => {
                const remove = detach;
                detach = undefined;
                remove?.();
            }
        };
        const stream = new SubscriptionStateStream(
            () => (detach ? this.channelState.receivers.get(channelName)?.subscriptionState : undefined),
            producer
        );
        return stream;
    }

    public select(channelName: string, eventName: string): Stream<any> {
        if (this.disposed) return Stream.empty();
        this.requireChannelName(channelName);
        const events$ = this.selectEvents(channelName, [eventName]);
        const snapshot = this.eventSnapshotter(channelName, eventName);
        if (!snapshot) return events$;
        const valid$ = isMemberEvent(eventName) ? events$.filter(isMember) : events$;
        return valid$.map(snapshot);
    }

    public selectWithMetadata(channelName: string, eventName: string): Stream<EventWithMetadata> {
        if (this.disposed) return Stream.empty();
        this.requireChannelName(channelName);
        if (channelName.startsWith("private-encrypted-")) {
            // Pusher's event-specific callbacks omit falsy decrypted data.
            return this.selectEvents(channelName, [eventName]).map(data => this.metadataEvent(data));
        }

        const snapshot = this.eventSnapshotter(channelName, eventName);
        const events$ = this.listenToChannel<EventWithMetadata>(
            channelName,
            (receiver, listener) => {
                const {channel, metadataEvents} = receiver;
                return this.addListener(metadataEvents, eventName, listener, listeners => {
                    const callback = (data: any, metadata?: {user_id?: string | number}) => {
                        if (
                            isMemberEvent(eventName) &&
                            (this.acknowledgements.isExpired(channel) || !isMember(data))
                        )
                            return;
                        const userId = metadata?.user_id;
                        this.dispatchMetadata(
                            listeners,
                            data,
                            userId === undefined ? undefined : String(userId)
                        );
                    };
                    channel.bind(eventName, callback);
                    return () => channel.unbind(eventName, callback);
                });
            },
            true,
            eventName === SUBSCRIPTION_ERROR ? data => this.metadataEvent(data) : undefined
        );
        if (!snapshot) return events$;
        return events$.map(event => {
            event.data = snapshot(event.data);
            return event;
        });
    }

    public selectSendErrors(channelName: string): Stream<SendError> {
        if (this.disposed) return Stream.empty();
        let detach: (() => void) | undefined;
        const stream = Stream.createWithMemory<SendError>({
            start: listener => {
                if (this.disposed) return listener.complete();
                const errors = this.channelSendErrors(channelName);
                errors.selectors.add(listener);
                detach = () => {
                    errors.selectors.delete(listener);
                    if (errors.selectors.size === 0) this.sendErrors.delete(channelName);
                };
                if (errors.latest) this.notifySendError(listener, errors.latest);
            },
            stop: () => {
                const remove = detach;
                detach = undefined;
                remove?.();
            }
        });
        return this.guardSendErrorReplay(stream);
    }

    public send(input: PayloadInput): void {
        if (this.disposed) return;
        const {eventName, channelName, data} = input;
        const payload = {channelName, eventName, data};
        if (typeof eventName !== "string" || !eventName.startsWith("client-")) {
            if (this.onSendFailure) this.report({payload, reason: "invalid-event-name"});
            return;
        }
        const channel = this.pusher.channel(payload.channelName);
        const subscriptionState = this.channelState.receivers.get(channelName)?.subscriptionState;
        if (!channel || channel.subscriptionCancelled || typeof channel.trigger !== "function") {
            this.report({payload, reason: "channel-not-registered"});
        } else if (
            !payload.channelName.startsWith("private-") &&
            !payload.channelName.startsWith("presence-")
        ) {
            this.report({payload, reason: "public-channel"});
        } else if (this.connectionUnavailable()) {
            this.report({payload, reason: "connection-unavailable", cause: this.pusher.connection.state});
        } else if (
            this.pusher.connection.state === "connected" &&
            !channel.subscribed &&
            (!channel.subscriptionPending || this.acknowledgements.isExpired(channel)) &&
            subscriptionState?.status === "failed"
        ) {
            const {cause} = subscriptionState;
            this.report({payload, reason: "subscription-error", ...(cause === undefined ? {} : {cause})});
        } else if (this.pending.full) {
            this.report({payload, reason: "queue-overflow"});
        } else {
            const receiver = this.getReceiver(channelName, channel);
            if (!receiver.unbindGlobal && !receiver.unbindOutbound) {
                this.bindOutbound(channelName, receiver);
            }
            if (!this.pending.has(channelName) && !this.draining.has(channelName) && this.canSend(channel)) {
                this.sendImmediately(channel, payload);
                return;
            }
            this.pending.enqueue(payload);
            this.waitForSubscription(channelName);
            this.drain(channel, channelName);
        }
    }

    public selectMembers(channelName: string): Stream<Member[]> {
        this.requirePresenceChannel(channelName);

        if (this.disposed) return Stream.empty();
        let detach: (() => void) | undefined;
        return Stream.createWithMemory<Member[]>({
            start: listener => {
                if (this.disposed) return listener.complete();
                const roster = this.channelMembers(channelName);
                let emitted = false;
                let lastEntries: Member[] | undefined;
                const rosterListener: Listener<Member[]> = {
                    next: members => {
                        if (lastEntries === members) return;
                        lastEntries = members;
                        emitted = true;
                        this.emitMemberSnapshot(members, listener);
                    },
                    error: error => {
                        emitted = true;
                        listener.error(error);
                    },
                    complete: () => this.completeListener(listener)
                };
                roster.listeners.add(rosterListener);
                detach = () => {
                    roster.listeners.delete(rosterListener);
                    if (roster.listeners.size > 0) return;
                    this.channelState.memberStreams.delete(channelName);
                    roster.subscription?.unsubscribe();
                };
                if (roster.listeners.size === 1) this.watchRoster(roster);
                if (emitted || this.disposed) return;
                if (this.subscribe(channelName, listener) && !emitted) {
                    this.emitInitialMembers(channelName, roster, rosterListener);
                }
            },
            stop: () => {
                const remove = detach;
                detach = undefined;
                remove?.();
            }
        });
    }

    public selectMemberAdded(channelName: string): Stream<Member> {
        this.requirePresenceChannel(channelName);
        return this.select(channelName, MEMBER_ADDED);
    }

    public selectMemberRemoved(channelName: string): Stream<Member> {
        this.requirePresenceChannel(channelName);
        return this.select(channelName, MEMBER_REMOVED);
    }

    public isolateSink(sink: Stream<PayloadInput>, scope: string): Stream<PayloadInput> {
        return isolatePusherSink(sink, scope);
    }

    public isolateSource(source: PusherSource, scope: string): PusherSource {
        return isolatePusherSource(source, scope, this, stream => this.guardSendErrorReplay(stream));
    }

    public retainChannel(channelName: string): void {
        this.channelState.outboundChannels.add(channelName);
    }

    public releaseOutboundChannel(channelName: string): void {
        this.pending.release(channelName);
        if (this.channelState.outboundChannels.delete(channelName)) {
            if (this.channelState.receivers.has(channelName)) this.releaseReceiveChannel(channelName);
            else this.unsubscribeIfUnused(channelName);
        }
    }

    private completeStreams(listeners: Set<Listener<any>>): void {
        const errors: unknown[] = [];
        const complete = (notify: () => void) => {
            try {
                notify();
            } catch (error) {
                errors.push(error);
            }
        };
        [this.channelResets$, this.connectionState$].forEach(stream =>
            complete(() => {
                // Cancel xstream's deferred stop if the last listener just unsubscribed.
                stream.addListener({});
                stream.shamefullySendComplete();
            })
        );
        listeners.forEach(listener => complete(() => this.completeListener(listener)));
        if (errors.length) throw errors[0];
    }

    private completeListener<T>(listener: Listener<T>): void {
        // xstream passes the stream itself to producer.start. Cancel its deferred stop too.
        if (listener instanceof Stream) listener.addListener({});
        listener.complete();
    }

    private bindConnection<T>(
        state: string,
        handler: (change: T) => void,
        connection: Pusher["connection"] | Pusher["connection"]["connection"] = this.pusher.connection
    ): () => void {
        connection.bind(state, handler);
        const unbind = () => connection.unbind(state, handler);
        this.connectionUnbind.add(unbind);
        return () => {
            if (this.connectionUnbind.delete(unbind)) unbind();
        };
    }

    private trigger(channel: Channel, payload: PayloadInput, retain = true): SendError | undefined {
        let accepted: boolean;
        try {
            accepted = channel.trigger(payload.eventName, payload.data);
        } catch (cause) {
            return {payload, reason: "trigger-error", cause};
        }
        if (accepted === false) return {payload, reason: "trigger-rejected"};
        if (retain && !this.disposed) this.retainChannel(payload.channelName);
        return undefined;
    }

    private report(error: SendNotification): void {
        if (this.disposed) return;
        if (this.reportingSendError) {
            this.deferSendError(error);
            return;
        }

        this.withSendErrorGuard(() => {
            if (error.reason === "invalid-event-name") {
                this.onSendFailure?.(error);
                return;
            }
            const failure = this.onSendFailure && this.createSendFailure(error);
            this.emitSendError(error);
            if (failure && !this.disposed) this.onSendFailure?.(failure);
        });
    }

    private guardSendErrorReplay(stream: Stream<SendError>): Stream<SendError> {
        // MemoryStream replays directly to additional listeners without starting the producer.
        const add = stream._add.bind(stream);
        const observers = new WeakMap<InternalListener<SendError>, InternalListener<SendError>>();
        stream._add = listener => {
            let observer = observers.get(listener);
            if (!observer) {
                // Keep xstream's operator links visible for cycle detection.
                observer = Object.assign(Object.create(listener), {
                    _n: (error: SendError) => this.notifySendErrorObserver(() => listener._n(error)),
                    _e: (cause: unknown) => listener._e(cause),
                    _c: () => listener._c()
                }) as InternalListener<SendError>;
                observers.set(listener, observer);
            }
            this.withSendErrorGuard(() => add(observer));
        };
        stream._remove = listener =>
            Stream.prototype._remove.call(stream, observers.get(listener) ?? listener);
        return stream;
    }

    private withSendErrorGuard(notify: () => void): void {
        const wasReporting = this.reportingSendError;
        this.reportingSendError = true;
        try {
            notify();
        } finally {
            this.reportingSendError = wasReporting;
        }
    }

    private deferSendError(error: SendNotification): boolean {
        if (this.deferredSendErrors.length >= MAX_DEFERRED_SEND_ERRORS) return false;
        this.deferredSendErrors.push(error);
        // Notifications raised by a listener must wait for the next turn.
        if (this.reportingSendError) {
            this.remainingFailures = 0;
            this.scheduleSendErrorFlush();
        }
        return true;
    }

    private flushSendErrors(): void {
        const queue = this.deferredSendErrors;
        if (!queue.length || this.reportingSendError) return;
        const batchSize = Math.min(queue.length, this.remainingFailures);
        this.remainingFailures -= batchSize;
        try {
            for (let index = 0; index < batchSize && queue.length; index++) {
                this.report(queue.dequeue());
            }
        } finally {
            if (!this.disposed) this.scheduleSendErrorFlush();
        }
    }

    private scheduleSendErrorFlush(): void {
        // Even a partial batch shares its remaining budget with later failures this turn.
        this.sendErrorFlushTimer ??= setTimeout(() => {
            this.sendErrorFlushTimer = undefined;
            this.remainingFailures = SEND_BATCH_SIZE;
            this.flushSendErrors();
        }, 0);
    }

    private emitSendError(error: SendError): void {
        const errors = this.sendErrors.get(error.payload.channelName);
        if (!errors) return;
        errors.latest = error;
        errors.selectors.snapshot().forEach(listener => this.notifySendError(listener, error));
    }

    private notifySendError(listener: Listener<SendError>, error: SendError): void {
        if (this.disposed) return;
        this.notifySendErrorObserver(() => listener.next({...error, payload: {...error.payload}}));
    }

    private notifySendErrorObserver(notify: () => void): void {
        try {
            notify();
        } catch (cause) {
            console.error("Pusher send error listener threw", cause);
        }
    }

    private channelSendErrors(channelName: string): SendErrorStream {
        const existing = this.sendErrors.get(channelName);
        if (existing) return existing;
        const errors = {
            selectors: new ListenerCollection<SendError>()
        };
        this.sendErrors.set(channelName, errors);
        return errors;
    }

    private connectionUnavailable(): boolean {
        return UNAVAILABLE_STATES.indexOf(this.pusher.connection.state) !== -1;
    }

    private waitForSubscription(channelName: string): void {
        const channel = this.channelState.receivers.get(channelName)!.channel;
        const {state, connection} = this.pusher.connection;
        if (state !== "connected" || !connection || channel.subscribed) return;
        if (this.subscriptionTimers.has(channelName)) return;

        const timer = setTimeout(() => {
            this.subscriptionTimers.delete(channelName);
            this.failQueuedSubscription(
                channelName,
                new Error("Channel subscription confirmation timed out")
            );
        }, SUBSCRIPTION_WAIT_MS);
        this.subscriptionTimers.set(channelName, timer);
    }

    private clearSubscriptionTimers(): void {
        this.subscriptionTimers.forEach(timer => clearTimeout(timer));
        this.subscriptionTimers.clear();
    }

    private clearSubscriptionTimer(channelName: string): void {
        clearTimeout(this.subscriptionTimers.get(channelName));
        this.subscriptionTimers.delete(channelName);
    }

    private failPending(state: string): void {
        this.clearSubscriptionTimers();
        const pending = this.pending.detachAll();
        pending.forEach(queue => this.enqueueFailures(queue, "connection-unavailable", state));
        pending.forEach((_queue, channelName) => this.releaseReceiveChannel(channelName));
        this.flushSendErrors();
    }

    private enqueueFailures(
        queue: SendQueue<PayloadInput>,
        reason: "connection-unavailable" | "subscription-error",
        cause: unknown
    ): void {
        while (queue.length) {
            if (!this.deferSendError({payload: queue.dequeue(), reason, cause})) break;
        }
    }

    private sendImmediately(channel: Channel, payload: PayloadInput): void {
        const {channelName} = payload;
        this.draining.add(channelName);
        try {
            const error = this.trigger(channel, payload);
            if (error) this.report(error);
        } finally {
            this.releaseReceiveChannel(channelName);
            this.continueDrain(channel, channelName);
        }
    }

    private drain(channel: Channel, channelName: string): void {
        const queued = this.pending.get(channelName);
        if (!queued || this.draining.has(channelName) || !this.canSend(channel)) return;

        this.clearSubscriptionTimer(channelName);
        this.draining.add(channelName);
        try {
            const batchSize = queued.length;
            for (let sent = 0; sent < batchSize && this.pending.get(channelName) === queued; sent++) {
                if (!this.remainingSends || !this.canSend(channel)) break;
                this.remainingSends--;
                const {payload, retain} = this.pending.dequeue(channelName);
                const error = this.trigger(channel, payload, retain);
                if (error && !this.disposed) {
                    this.deferSendError(error);
                    this.flushSendErrors();
                }
            }
        } finally {
            if (this.pending.get(channelName) === queued && !queued.length) {
                this.pending.detach(channelName);
                this.releaseReceiveChannel(channelName);
            }
            this.continueDrain(channel, channelName);
        }
    }

    private canSend(channel: Channel): boolean {
        const {state, connection} = this.pusher.connection;
        return state === "connected" && channel.subscribed && Boolean(connection);
    }

    private continueDrain(channel: Channel, channelName: string): void {
        if (this.pending.has(channelName) && this.canSend(channel)) {
            this.deferredDrains.push(channelName);
        } else {
            this.draining.delete(channelName);
        }

        // Even a completed queue uses part of this turn's shared allowance.
        if (this.disposed || (!this.deferredDrains.length && this.remainingSends === SEND_BATCH_SIZE)) return;
        this.drainTimer ??= setTimeout(() => this.resumeDrains(), 0);
    }

    private resumeDrains(): void {
        this.drainTimer = undefined;
        this.remainingSends = SEND_BATCH_SIZE;
        const count = this.deferredDrains.length;
        for (let index = 0; index < count && this.remainingSends && this.deferredDrains.length; index++) {
            const channelName = this.deferredDrains.dequeue();
            this.draining.delete(channelName);
            const receiver = this.channelState.receivers.get(channelName);
            if (receiver) this.drain(receiver.channel, channelName);
        }
    }

    private failSubscription(channelName: string, cause: unknown): void {
        this.failQueuedSubscription(channelName, cause, () =>
            this.updateSubscriptionState(channelName, {status: "failed", cause})
        );
    }

    private failQueuedSubscription(channelName: string, cause: unknown, notify?: () => void): void {
        this.clearSubscriptionTimer(channelName);
        const queued = this.pending.detach(channelName);
        if (queued) this.enqueueFailures(queued, "subscription-error", cause);
        notify?.();
        this.releaseReceiveChannel(channelName);
        this.flushSendErrors();
    }

    private createSendFailure({payload, reason, cause}: SendError): SendFailure | undefined {
        switch (reason) {
            case "channel-not-registered":
                return {payload: {...payload}, reason: "channel-not-found"};
            case "trigger-rejected":
                return {payload: {...payload}, reason};
            case "trigger-error":
                return {payload: {...payload}, reason, error: cause};
            default:
                return undefined;
        }
    }

    private recoverSubscription(channel: Channel, reconnect: boolean): void {
        const receiver = this.channelState.receivers.get(channel.name);
        if (receiver) receiver.pendingError = undefined;
        const error = {
            type: "SubscriptionError",
            error: "Channel subscription acknowledgement timed out"
        };
        this.failSubscription(channel.name, error);
        if (this.disposed) return;
        if (reconnect) this.pusher.disconnect();
        try {
            const listeners = receiver?.events.get(SUBSCRIPTION_ERROR);
            if (listeners) this.dispatch(listeners, error);
            const metadataListeners = receiver?.metadataEvents.get(SUBSCRIPTION_ERROR);
            if (metadataListeners) this.dispatchMetadata(metadataListeners, error);
        } finally {
            if (reconnect && !this.disposed) this.pusher.connect();
        }
    }

    private observeConnection(): MemoryStream<ConnectionState> {
        const connection = this.pusher.connection;
        let unbind: Array<() => void> = [];

        const states = new ConnectionStateStream({
            _start: listener => {
                if (this.disposed) return listener._c();
                // Accept standalone named events until the first state_change.
                let pendingReset: ConnectionState | "unobserved" | undefined = "unobserved";
                unbind = [
                    this.bindConnection("state_change", ({current}: {current: ConnectionState}) => {
                        pendingReset = CHANNEL_RESET_STATES.indexOf(current) !== -1 ? current : undefined;
                        if (pendingReset) states.prepareReset(current);
                        else listener._n(current);
                    }),
                    // The SDK and driver reset channels in earlier handlers for these events.
                    ...CHANNEL_RESET_STATES.map(state =>
                        this.bindConnection(state, () => {
                            // Consume the latest transition before a listener can trigger another reset.
                            if (pendingReset !== "unobserved") {
                                if (pendingReset !== state) return;
                                pendingReset = undefined;
                            }
                            listener._n(state);
                        })
                    )
                ];
                listener._n(connection.state as ConnectionState);
            },
            _stop: () => {
                unbind.forEach(remove => remove());
                unbind = [];
            }
        });
        return states;
    }

    private collectListeners<T>(events: ChannelListeners<T>, listeners: Set<Listener<any>>): void {
        events.forEach(group => {
            group.snapshot().forEach(listener => listeners.add(listener));
            group.clear();
            group.unbind?.();
        });
        events.clear();
    }

    private watchTransportClosures(): () => void {
        let unbindTransport: (() => void) | undefined;
        const stopWatchingTransport = () => {
            unbindTransport?.();
            unbindTransport = undefined;
        };
        const watchTransport = () => {
            stopWatchingTransport();
            const transport = this.pusher.connection.connection;
            if (!transport) return;
            unbindTransport = this.bindConnection(
                "closed",
                () => {
                    stopWatchingTransport();
                    this.acknowledgements.reset();
                    this.clearSubscriptionTimers();
                    this.resetSubscriptionStates();
                    this.channelResets$.shamefullySendNext(undefined);
                },
                transport
            );
        };
        this.bindConnection("connected", watchTransport);
        watchTransport();
        return stopWatchingTransport;
    }

    private channelMembers(channelName: string): MemberStream {
        const {memberStreams} = this.channelState;
        const existing = memberStreams.get(channelName);
        if (existing) return existing;

        const changes$ = this.selectEvents(
            channelName,
            [SUBSCRIPTION_SUCCEEDED, MEMBER_ADDED, MEMBER_REMOVED],
            false
        )
            .map(() => this.pusher.channel(channelName) as PresenceChannel)
            .filter(channel => channel.subscribed)
            .map(channel => roster.entries ?? readMemberEntries(channel.members));

        const roster: MemberStream = {stream: changes$, listeners: new ListenerCollection(), revision: 0};
        memberStreams.set(channelName, roster);
        return roster;
    }

    private watchRoster(roster: MemberStream): void {
        roster.subscription = roster.stream.subscribe({
            next: members => this.publishRoster(roster, members),
            error: error => {
                roster.listeners.snapshot().forEach(observer => {
                    try {
                        observer.error(error);
                    } catch (cause) {
                        console.error("Pusher receive selector threw", cause);
                    }
                });
            }
        });
    }

    private publishRoster(roster: MemberStream, entries?: Member[]): void {
        roster.entries = entries;
        const revision = ++roster.revision;
        this.dispatch(roster.listeners, entries ?? [], () => roster.revision === revision);
    }

    private requireChannelName(channelName: string): void {
        if (channelName in Object.prototype) {
            throw new Error(
                `Invalid channel name "${channelName}": it conflicts with an inherited property.`
            );
        }
    }

    private requirePresenceChannel(channelName: string): void {
        if (!channelName.startsWith("presence-")) {
            throw new Error(`Cannot select members of "${channelName}". A presence channel is required.`);
        }
    }

    private eventSnapshotter(channelName: string, eventName: string): ((data: any) => any) | undefined {
        if (isMemberEvent(eventName)) return toMember;
        if (eventName !== SUBSCRIPTION_SUCCEEDED) return undefined;
        return data => {
            if (!data || !channelName.startsWith("presence-")) return data;
            const channel = this.pusher.channel(channelName) as PresenceChannel | undefined;
            return data === channel?.members ? snapshotMembers(data) : data;
        };
    }

    private selectEvents(
        channelName: string,
        eventNames: readonly string[],
        subscribeOnStart = true
    ): Stream<any> {
        return this.listenToChannel(
            channelName,
            (receiver, listener) => {
                const remove = eventNames.map(eventName =>
                    this.addListener(receiver.events, eventName, listener)
                );
                return () => remove.forEach(detach => detach());
            },
            subscribeOnStart,
            eventNames.indexOf(SUBSCRIPTION_ERROR) !== -1 ? data => data : undefined
        );
    }

    private listenToChannel<T>(
        channelName: string,
        attach: (receiver: ChannelReceivers, listener: Listener<T>) => () => void,
        subscribeOnStart = true,
        mapSubscriptionError?: (data: any) => T
    ): Stream<T> {
        let detach: (() => void) | undefined;
        return Stream.create({
            start: listener => {
                if (this.disposed) return listener.complete();
                let receiver: ChannelReceivers;
                try {
                    receiver = this.getReceiver(channelName);
                } catch (error) {
                    listener.error(error);
                    return;
                }
                this.bindGlobal(channelName, receiver);
                detach = attach(receiver, listener);
                if (mapSubscriptionError && receiver.pendingError) {
                    // Deliver the buffered result once before allowing another attempt.
                    const {data} = receiver.pendingError;
                    receiver.pendingError = undefined;
                    listener.next(mapSubscriptionError(data));
                } else if (subscribeOnStart) {
                    this.subscribe(channelName, listener);
                }
            },
            stop: () => {
                detach?.();
                detach = undefined;
                this.releaseReceiveChannel(channelName);
            }
        });
    }

    private addListener<T>(
        events: ChannelListeners<T>,
        eventName: string,
        listener: Listener<T>,
        bind?: (listeners: ListenerCollection<T>) => () => void
    ): () => void {
        let listeners = events.get(eventName);
        if (!listeners) {
            const entry = new EventListeners<T>();
            entry.unbind = bind?.(entry);
            events.set(eventName, entry);
            listeners = entry;
        }

        const entry = listeners;
        entry.add(listener);
        return () => {
            if (!entry.delete(listener)) return;
            if (entry.size > 0) return;
            events.delete(eventName);
            entry.unbind?.();
        };
    }

    private dispatchMetadata(
        listeners: ListenerCollection<EventWithMetadata>,
        data: any,
        userId?: string
    ): void {
        this.notifyListeners(listeners, listener => listener.next(this.metadataEvent(data, userId)));
    }

    private metadataEvent(data: any, userId?: string): EventWithMetadata {
        return {data, metadata: userId === undefined ? {} : {user_id: userId}};
    }

    private dispatch<T>(
        listeners: ListenerCollection<T>,
        data: T,
        isCurrent?: () => boolean,
        snapshot?: readonly Listener<T>[]
    ): void {
        this.notifyListeners(listeners, listener => listener.next(data), isCurrent, snapshot);
    }

    private notifyListeners<T>(
        listeners: ListenerCollection<T>,
        notify: (listener: Listener<T>) => void,
        isCurrent?: () => boolean,
        snapshot = listeners.snapshot()
    ): void {
        for (const listener of snapshot) {
            if (this.disposed || isCurrent?.() === false) return;
            try {
                notify(listener);
            } catch (error) {
                console.error("Pusher receive selector threw", error);
            }
        }
    }

    private subscribe(channelName: string, listener?: Listener<any>): boolean {
        const receiver = this.channelState.receivers.get(channelName)!;
        // Pusher still reports connected during the retry delay. It will subscribe registered channels on reconnect.
        const {state, connection} = this.pusher.connection;
        if (state === "connected" && !connection) return true;

        const alreadySubscribing = receiver.subscribing;
        receiver.subscribing = true;
        try {
            if (this.acknowledgements.isExpired(receiver.channel)) {
                // Acknowledgements identify only the channel, so an explicit retry needs a fresh socket.
                this.pusher.disconnect();
                if (!this.disposed) this.pusher.connect();
            } else {
                this.pusher.subscribe(channelName);
            }
            return true;
        } catch (error) {
            // A synchronous authorization throw bypasses Pusher's pending-state reset.
            const channel = this.pusher.channel(channelName);
            if (channel) channel.subscriptionPending = false;
            this.failSubscription(channelName, error);
            listener?.error(error);
            return false;
        } finally {
            receiver.subscribing = alreadySubscribing;
        }
    }

    private emitInitialMembers(
        channelName: string,
        roster: MemberStream,
        listener: Listener<Member[]>
    ): void {
        let members: Member[];
        try {
            const channel = this.pusher.channel(channelName) as PresenceChannel | undefined;
            if (!channel?.subscribed) return;
            members = roster.entries ??= readMemberEntries(channel.members);
        } catch (error) {
            listener.error(error);
            return;
        }
        listener.next(members);
    }

    private emitMemberSnapshot(members: Member[], listener: Listener<Member[]>): void {
        let snapshot: Member[];
        try {
            snapshot = members.map(toMember);
        } catch (error) {
            listener.error(error);
            return;
        }
        try {
            listener.next(snapshot);
        } catch (error) {
            console.error("Pusher receive selector threw", error);
        }
    }

    private getReceiver(channelName: string, registeredChannel?: Channel): ChannelReceivers {
        const {receivers, cancelledChannels} = this.channelState;
        const existing = receivers.get(channelName);
        if (existing) return existing;

        const channel = registeredChannel ?? this.pusher.channels.add(channelName, this.pusher);
        if (channelName.startsWith("presence-")) protectMemberRoster(channel as PresenceChannel);
        this.acknowledgements.watch(channel);
        if (channel.subscriptionCancelled) {
            channel.reinstateSubscription();
            cancelledChannels.get(channel)?.();
            this.acknowledgements.resume(channel);
        }
        const receiver: ChannelReceivers = {
            channel,
            events: new Map(),
            metadataEvents: new Map(),
            subscriptionState: Object.freeze({status: channel.subscribed ? "ready" : "joining"}),
            subscriptionListeners: new ListenerCollection()
        };
        receivers.set(channelName, receiver);
        return receiver;
    }

    private hasErrorListener<T>(listeners?: EventListeners<T>): boolean {
        // xstream defers producer teardown, and metadata selectors also have a downstream map.
        return (listeners?.snapshot() ?? []).some(
            listener => listener instanceof Stream && !listener._hasNoSinks(listener, [])
        );
    }

    private bindGlobal(channelName: string, receiver: ChannelReceivers): void {
        if (receiver.unbindGlobal) return;
        receiver.unbindOutbound?.();
        receiver.unbindOutbound = undefined;
        const {channel, events, metadataEvents} = receiver;
        const callback = (eventName: string, data: any) => {
            if (isMemberEvent(eventName) && this.acknowledgements.isExpired(channel)) return;
            if (eventName === SUBSCRIPTION_ERROR) this.failSubscription(channelName, data);

            const listeners = events.get(eventName);
            if (
                eventName === SUBSCRIPTION_ERROR &&
                receiver.subscribing &&
                !this.hasErrorListener(listeners) &&
                !this.hasErrorListener(metadataEvents.get(eventName))
            ) {
                receiver.pendingError = {data};
                return;
            }
            if (eventName === SUBSCRIPTION_ERROR || eventName === SUBSCRIPTION_SUCCEEDED) {
                receiver.pendingError = undefined;
            }
            if (eventName === SUBSCRIPTION_SUCCEEDED || isMemberEvent(eventName)) {
                const roster = this.channelState.memberStreams.get(channelName);
                if (roster) roster.entries = undefined;
            }
            if (eventName === SUBSCRIPTION_SUCCEEDED && channel.subscribed) {
                this.completeSubscription(
                    channelName,
                    channel,
                    listeners && (() => this.dispatch(listeners, data))
                );
                return;
            }
            if (listeners) this.dispatch(listeners, data);
        };
        channel.bind_global(callback);
        receiver.unbindGlobal = () => channel.unbind_global(callback);
    }

    private resetSubscriptionStates(): void {
        const state: SubscriptionState = {status: "joining"};
        const notifications: (() => void)[] = [];
        this.channelState.receivers.forEach((receiver, channelName) => {
            receiver.pendingError = undefined;
            const notify = this.commitSubscriptionState(channelName, state);
            if (notify) notifications.push(notify);
        });
        notifications.forEach(notify => notify());
    }

    private updateSubscriptionState(channelName: string, state: SubscriptionState): void {
        this.commitSubscriptionState(channelName, state)?.();
    }

    private commitSubscriptionState(channelName: string, state: SubscriptionState): (() => void) | undefined {
        const receiver = this.channelState.receivers.get(channelName);
        if (!receiver || (state.status !== "failed" && receiver.subscriptionState.status === state.status)) {
            return;
        }
        receiver.subscriptionState = Object.freeze(state);
        const listeners = receiver.subscriptionListeners;
        if (listeners.size === 0) return;
        const snapshot = listeners.snapshot();
        return () => this.dispatch(listeners, state, () => receiver.subscriptionState === state, snapshot);
    }

    private completeSubscription(channelName: string, channel: Channel, publish?: () => void): void {
        const notifyReady = this.commitSubscriptionState(channelName, {status: "ready"});
        publish?.();
        notifyReady?.();
        this.drain(channel, channelName);
    }

    private bindOutbound(channelName: string, receiver: ChannelReceivers): void {
        const {channel} = receiver;
        const succeeded = () => this.completeSubscription(channelName, channel);
        const failed = (cause: unknown) => this.failSubscription(channelName, cause);
        channel.bind(SUBSCRIPTION_SUCCEEDED, succeeded);
        channel.bind(SUBSCRIPTION_ERROR, failed);
        receiver.unbindOutbound = () => {
            channel.unbind(SUBSCRIPTION_SUCCEEDED, succeeded);
            channel.unbind(SUBSCRIPTION_ERROR, failed);
        };
    }

    private releaseReceiveChannel(channelName: string): void {
        const {receivers} = this.channelState;
        const receiver = receivers.get(channelName);
        if (
            !receiver ||
            receiver.events.size ||
            receiver.metadataEvents.size ||
            receiver.subscriptionListeners.size
        )
            return;

        receiver.unbindGlobal?.();
        receiver.unbindGlobal = undefined;
        receiver.pendingError = undefined;
        if (this.pending.has(channelName) || this.channelState.outboundChannels.has(channelName)) {
            if (!receiver.unbindOutbound) this.bindOutbound(channelName, receiver);
            return;
        }

        receiver.unbindOutbound?.();
        receivers.delete(channelName);
        this.unsubscribeIfUnused(channelName, receiver.channel);
    }

    private unsubscribeIfUnused(channelName: string, receiverChannel?: Channel): void {
        const {receivers, outboundChannels, cancelledChannels} = this.channelState;
        if (receivers.has(channelName) || outboundChannels.has(channelName)) return;

        const channel = receiverChannel ?? this.pusher.channel(channelName);
        if (channel) this.authorization?.cancelKeyRefresh(channel);
        if (receiverChannel && this.pusher.channel(channelName) !== receiverChannel) return;
        if (channel) this.acknowledgements.prepareForUnsubscribe(channel);
        if (channel?.subscriptionPending) {
            // Pusher can remove the channel immediately if no subscribe frame was sent.
            if (this.authorization?.cancelInitial(channel)) channel.subscriptionPending = false;
            else this.watchCancelledChannel(channel);
        }
        this.pusher.unsubscribe(channelName);
        if (
            cancelledChannels.size >= MAX_CANCELLED_CHANNELS &&
            this.pusher.connection.state === "connected"
        ) {
            // Acknowledgements carry only a channel name. Rotate once for the whole batch.
            this.pusher.disconnect();
            if (!this.disposed) this.pusher.connect();
        }
    }

    private watchCancelledChannel(channel: Channel): void {
        const {cancelledChannels} = this.channelState;
        if (cancelledChannels.has(channel)) return;

        const event = SUBSCRIPTION_ERROR;
        const cleanup = () => {
            channel.unbind(event, onError);
            cancelledChannels.delete(channel);
        };
        const onError = () => {
            if (cancelledChannels.get(channel) !== cleanup) return;
            cleanup();
            if (channel.subscriptionCancelled && this.pusher.channel(channel.name) === channel) {
                this.pusher.unsubscribe(channel.name);
            }
        };
        cancelledChannels.set(channel, cleanup);
        channel.bind(event, onError);
    }

    private removeCancelledChannels(): void {
        // Pusher resets pending subscriptions before these connection callbacks run.
        const {cancelledChannels} = this.channelState;
        cancelledChannels.forEach((cleanup, channel) => {
            cleanup();
            if (channel.subscriptionCancelled && this.pusher.channel(channel.name) === channel) {
                this.pusher.unsubscribe(channel.name);
            }
        });
    }
}

interface ChannelState {
    receivers: Map<string, ChannelReceivers>;
    memberStreams: Map<string, MemberStream>;
    outboundChannels: Set<string>;
    cancelledChannels: Map<Channel, () => void>;
}

interface SendErrorStream {
    latest?: SendError;
    selectors: ListenerCollection<SendError>;
}

interface MemberStream {
    listeners: ListenerCollection<Member[]>;
    stream: Stream<Member[]>;
    subscription?: Subscription;
    entries?: Member[] | undefined;
    revision: number;
}

interface ChannelReceivers {
    channel: Channel;
    events: ChannelListeners;
    metadataEvents: ChannelListeners<EventWithMetadata>;
    subscriptionState: SubscriptionState;
    subscriptionListeners: ListenerCollection<SubscriptionState>;
    unbindGlobal?: (() => void) | undefined;
    unbindOutbound?: (() => void) | undefined;
    subscribing?: boolean | undefined;
    pendingError?: {data: any} | undefined;
}

class EventListeners<T> extends ListenerCollection<T> {
    public unbind?: (() => void) | undefined;
}

type ChannelListeners<T = any> = Map<string, EventListeners<T>>;
