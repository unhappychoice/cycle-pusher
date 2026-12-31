import Pusher, {Channel, PresenceChannel} from "pusher-js";
import {InternalProducer, Listener, MemoryStream, Stream, Subscription} from "xstream";
import {AbandonedSubscriptions, SUBSCRIPTION_ERROR} from "./abandonedSubscriptions";
import type {ChannelAuthorization} from "./authorization";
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
import {isolatePusherSink, isolatePusherSource, registerSendErrorReplayGuard} from "./isolation";
import {ListenerCollection, SnapshotSet} from "./listenerCollection";
import {ConnectionStateStream, IsolatedStream, receiveStream, SendErrorSelector} from "./listenerStreams";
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
import {SendFailureScheduler} from "./sendFailureScheduler";
import {StateStream} from "./stateStream";
import {SubscriptionAcknowledgements} from "./subscriptionAcknowledgements";
import {SubscriptionStateStream} from "./subscriptionStateStream";

const UNAVAILABLE_STATES = ["unavailable", "failed", "disconnected"];
const CHANNEL_RESET_STATES: ConnectionState[] = ["connecting", "disconnected"];
const NAMED_CONNECTION_STATES: ConnectionState[] = [...CHANNEL_RESET_STATES, "connected"];
const PREPARE_ROSTER = Symbol("prepare roster");
const AUTHORIZATION_FAILURE_BATCH_SIZE = 100;
const SEND_BATCH_SIZE = 100;
const SUBSCRIPTION_WAIT_MS = 20_000;

type SendNotification = SendError | Extract<SendFailure, {reason: "invalid-event-name"}>;

export class MainPusherSource implements PusherSource {
    private connectionState$: MemoryStream<ConnectionState>;
    private readonly pending = new PendingSends();
    private subscriptionTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private retainAfterTrigger = new Map<string, boolean>();
    private draining = new Set<string>();
    private remainingSends = SEND_BATCH_SIZE;
    private drainTimer: ReturnType<typeof setTimeout> | undefined;
    private sendErrors = new Map<string, SendErrorStream>();
    private readonly failures = new SendFailureScheduler<SendNotification>(error =>
        this.deliverFailure(error)
    );
    private connectionUnbind = new Set<() => void>();
    private sinkSubscription?: Subscription;
    private channelState: ChannelState = {
        receivers: new Map(),
        memberStreams: new Map(),
        outboundChannels: new Set()
    };
    private readonly channelResets$ = new IsolatedStream<void>({
        _start: listener => {
            if (this.disposed) listener._c();
        },
        _stop: () => {}
    });
    private disposed = false;
    private readonly abandoned = new AbandonedSubscriptions(this.pusher, transport =>
        this.rotateConnection(transport)
    );
    private acknowledgements = new SubscriptionAcknowledgements(
        (channel, reconnect) => this.recoverSubscription(channel, reconnect),
        this.abandoned,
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
        registerSendErrorReplayGuard(this, stream => this.guardSendErrorReplay(stream));
        this.connectionState$ = this.observeConnection();
        this.bindChannelResets();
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
        this.draining.clear();
        this.failures.dispose();
        this.sinkSubscription?.unsubscribe();
        this.authorization?.dispose();
        this.connectionUnbind.forEach(unbind => unbind());
        this.connectionUnbind.clear();
        this.acknowledgements.reset();
        this.clearSubscriptionTimers();
        this.pending.detachAll();
        const {receivers, memberStreams, outboundChannels} = this.channelState;
        const listeners = new Set<Listener<any>>();
        memberStreams.forEach(roster =>
            roster.listeners.snapshot().forEach(listener => listeners.add(listener))
        );
        receivers.forEach(receiver => {
            this.clearAuthorizationFailures(receiver);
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
        this.abandoned.dispose();
        this.sendErrors.forEach(({selectors}) =>
            selectors.snapshot().forEach(({listener}) => listeners.add(listener))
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
                    complete: () => listener._c()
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
        return new SubscriptionStateStream(
            () => (detach ? this.channelState.receivers.get(channelName)?.subscriptionState : undefined),
            producer
        );
    }

    public select(channelName: string, eventName: string): Stream<any> {
        if (this.disposed) return Stream.empty();
        this.requireChannelName(channelName);
        const events$ = this.selectEvents(channelName, [eventName]);
        const snapshot = this.eventSnapshotter(channelName, eventName);
        if (!snapshot) return receiveStream(events$);
        const valid$ = isMemberEvent(eventName) ? events$.filter(isMember) : events$;
        return receiveStream(valid$.map(snapshot));
    }

    public selectWithMetadata(channelName: string, eventName: string): Stream<EventWithMetadata> {
        if (this.disposed) return Stream.empty();
        this.requireChannelName(channelName);
        // Pusher looks up event-specific callbacks after global callbacks have run.
        // Keep authorization errors on one dispatch path, including reentrant listeners.
        if (eventName === SUBSCRIPTION_ERROR || channelName.startsWith("private-encrypted-")) {
            return receiveStream(
                this.selectEvents(channelName, [eventName]).map(data => this.metadataEvent(data))
            );
        }

        const snapshot = this.eventSnapshotter(channelName, eventName);
        const events$ = this.listenToChannel<EventWithMetadata>(channelName, (receiver, listener) => {
            const {channel, metadataEvents} = receiver;
            return this.addListener(metadataEvents, eventName, listener, listeners => {
                const pending: (readonly Listener<EventWithMetadata>[])[] = [];
                listeners.capture = () => pending.push(listeners.snapshot());
                const callback = (data: any, metadata?: {user_id?: string | number}) => {
                    const recipients = pending.pop();
                    if (!recipients) return;
                    if (
                        isMemberEvent(eventName) &&
                        (this.acknowledgements.isExpired(channel) || !isMember(data))
                    )
                        return;
                    const userId = metadata?.user_id;
                    this.dispatchMetadata(
                        recipients,
                        data,
                        userId === undefined ? undefined : String(userId)
                    );
                };
                channel.bind(eventName, callback);
                return () => channel.unbind(eventName, callback);
            });
        });
        if (!snapshot) return receiveStream(events$);
        return receiveStream(
            events$.map(event => {
                event.data = snapshot(event.data);
                return event;
            })
        );
    }

    public selectSendErrors(channelName: string): Stream<SendError> {
        if (this.disposed) return Stream.empty();
        let detach: (() => void) | undefined;
        const stream = Stream.createWithMemory<SendError>({
            start: listener => {
                if (this.disposed) return listener.complete();
                const errors = this.channelSendErrors(channelName);
                const entry = {listener, selector};
                errors.selectors.add(entry);
                detach = () => {
                    errors.selectors.delete(entry);
                    if (errors.selectors.size === 0) this.sendErrors.delete(channelName);
                };
                if (errors.latest) listener.next(selector.prepareError(errors.latest));
            },
            stop: () => {
                const remove = detach;
                detach = undefined;
                remove?.();
            }
        });
        const selector = new SendErrorSelector(stream._prod);
        return this.guardSendErrorReplay(selector);
    }

    public send(input: PayloadInput): void {
        if (this.disposed) return;
        const {eventName, channelName, data} = input;
        const payload = {channelName, eventName, data};
        if (typeof eventName !== "string" || !eventName.startsWith("client-")) {
            if (this.onSendFailure) this.failures.report({payload, reason: "invalid-event-name"});
            return;
        }
        const channel = this.pusher.channel(payload.channelName);
        const subscriptionState = this.channelState.receivers.get(channelName)?.subscriptionState;
        if (!channel || channel.subscriptionCancelled || typeof channel.trigger !== "function") {
            this.failures.report({payload, reason: "channel-not-registered"});
        } else if (
            !payload.channelName.startsWith("private-") &&
            !payload.channelName.startsWith("presence-")
        ) {
            this.failures.report({payload, reason: "public-channel"});
        } else if (this.connectionUnavailable()) {
            this.failures.report({
                payload,
                reason: "connection-unavailable",
                cause: this.pusher.connection.state
            });
        } else if (
            this.pusher.connection.state === "connected" &&
            !channel.subscribed &&
            (!channel.subscriptionPending || this.acknowledgements.isExpired(channel)) &&
            subscriptionState?.status === "failed"
        ) {
            const {cause} = subscriptionState;
            this.failures.report({
                payload,
                reason: "subscription-error",
                ...(cause === undefined ? {} : {cause})
            });
        } else if (this.pending.full) {
            this.failures.report({payload, reason: "queue-overflow"});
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
        const stream = Stream.createWithMemory<Member[]>({
            start: listener => {
                if (this.disposed) return listener.complete();
                const roster = this.channelMembers(channelName);
                let emitted = false;
                let lastEntries: Member[] | undefined;
                let prepared: {entries: Member[]; snapshot: Member[]} | undefined;
                const rosterListener: Listener<RosterUpdate> = {
                    next: ({entries, prepare}) => {
                        if (lastEntries === entries) return;
                        let snapshot: Member[];
                        try {
                            snapshot =
                                prepared?.entries === entries ? prepared.snapshot : entries.map(toMember);
                        } catch (error) {
                            rosterListener.error(error);
                            return;
                        }
                        if (prepare) {
                            prepared = {entries, snapshot};
                            states.prepareState(snapshot);
                            return;
                        }
                        prepared = undefined;
                        lastEntries = entries;
                        emitted = true;
                        listener.next(snapshot);
                    },
                    error: error => {
                        emitted = true;
                        listener.error(error);
                    },
                    complete: () => listener.complete()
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
        const states = new StateStream<Member[]>(stream._prod, "Pusher receive selector threw");
        return states;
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
        return isolatePusherSource(source, scope);
    }

    public retainChannel(channelName: string): void {
        this.channelState.outboundChannels.add(channelName);
    }

    public releaseOutboundChannel(channelName: string): void {
        this.pending.release(channelName);
        if (this.retainAfterTrigger.has(channelName)) this.retainAfterTrigger.set(channelName, false);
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
        complete(() => this.channelResets$.shamefullySendComplete());
        complete(() => this.connectionState$.shamefullySendComplete());
        listeners.forEach(listener => complete(() => listener.complete()));
        if (errors.length) throw errors[0];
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
        const {channelName} = payload;
        this.retainAfterTrigger.set(channelName, retain);
        try {
            const accepted = channel.trigger(payload.eventName, payload.data);
            if (accepted === false) return {payload, reason: "trigger-rejected"};
            if (this.retainAfterTrigger.get(channelName) && !this.disposed) this.retainChannel(channelName);
            return undefined;
        } catch (cause) {
            return {payload, reason: "trigger-error", cause};
        } finally {
            this.retainAfterTrigger.delete(channelName);
        }
    }

    private deliverFailure(error: SendNotification): void {
        if (error.reason === "invalid-event-name") {
            this.onSendFailure?.(error);
            return;
        }
        const failure = this.onSendFailure && this.createSendFailure(error);
        this.emitSendError(error);
        if (failure && !this.disposed) this.onSendFailure?.(failure);
    }

    private guardSendErrorReplay(errors: Stream<SendError>): Stream<SendError> {
        // A mapped selector from a wrapped source also needs interruptible delivery.
        const stream: Stream<SendError> =
            errors instanceof MemoryStream && !(errors instanceof SendErrorSelector)
                ? new SendErrorSelector(errors._prod)
                : errors;
        // MemoryStream replays directly to additional listeners without starting the producer.
        const add = stream._add.bind(stream);
        stream._add = listener => this.failures.guard(() => add(listener));
        return stream;
    }

    private emitSendError(error: SendError): void {
        const errors = this.sendErrors.get(error.payload.channelName);
        if (!errors) return;
        errors.latest = error;
        const selectors = errors.selectors.snapshot();
        if (selectors.length === 1) {
            const {selector, listener} = selectors[0]!;
            const snapshot = selector.prepareError(error);
            if (!this.disposed) listener.next(snapshot);
            return;
        }
        // A listener can subscribe to any other selector from the first callback.
        const snapshots = selectors.map(({selector}) => selector.prepareError(error));
        selectors.forEach(({listener}, index) => {
            if (!this.disposed) listener.next(snapshots[index]!);
        });
    }

    private channelSendErrors(channelName: string): SendErrorStream {
        const existing = this.sendErrors.get(channelName);
        if (existing) return existing;
        const errors: SendErrorStream = {
            selectors: new SnapshotSet()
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
        this.failures.batch(() => {
            pending.forEach(queue => this.enqueueFailures(queue, "connection-unavailable", state));
            pending.forEach((_queue, channelName) => this.releaseReceiveChannel(channelName));
        });
    }

    private enqueueFailures(
        queue: SendQueue<PayloadInput>,
        reason: "connection-unavailable" | "subscription-error",
        cause: unknown
    ): void {
        while (queue.length) {
            if (!this.failures.enqueue({payload: queue.dequeue(), reason, cause})) break;
        }
    }

    private sendImmediately(channel: Channel, payload: PayloadInput): void {
        const {channelName} = payload;
        this.draining.add(channelName);
        try {
            const error = this.trigger(channel, payload);
            if (error) this.failures.report(error);
        } finally {
            this.releaseReceiveChannel(channelName);
            this.continueDrain(channel, channelName);
        }
    }

    private drain(channel: Channel, channelName: string): void {
        const queued = this.pending.get(channelName);
        if (
            !queued ||
            this.draining.has(channelName) ||
            this.pending.isDeferred(channelName) ||
            !this.canSend(channel)
        )
            return;

        this.clearSubscriptionTimer(channelName);
        this.draining.add(channelName);
        try {
            const batchSize = queued.length;
            for (let sent = 0; sent < batchSize && this.pending.get(channelName) === queued; sent++) {
                if (!this.remainingSends || !this.canSend(channel)) break;
                this.remainingSends--;
                const {payload, retain} = this.pending.dequeue(channelName);
                const error = this.trigger(channel, payload, retain);
                if (error) this.failures.enqueue(error);
            }
        } finally {
            if (this.pending.get(channelName) === queued && !queued.length) {
                this.pending.detach(channelName);
            }
            if (!this.pending.has(channelName)) this.releaseReceiveChannel(channelName);
            this.continueDrain(channel, channelName);
        }
    }

    private canSend(channel: Channel): boolean {
        const {state, connection} = this.pusher.connection;
        return state === "connected" && channel.subscribed && Boolean(connection);
    }

    private continueDrain(channel: Channel, channelName: string): void {
        this.draining.delete(channelName);
        const defer = this.pending.has(channelName) && this.canSend(channel);
        if (defer) this.pending.defer(channelName);

        // Even a completed queue uses part of this turn's shared allowance.
        if (this.disposed || (!defer && this.remainingSends === SEND_BATCH_SIZE)) return;
        this.drainTimer ??= setTimeout(() => this.resumeDrains(), 0);
    }

    private resumeDrains(): void {
        this.drainTimer = undefined;
        this.remainingSends = SEND_BATCH_SIZE;
        for (const channelName of this.pending.resumeDeferred()) {
            const receiver = this.channelState.receivers.get(channelName);
            if (receiver) this.drain(receiver.channel, channelName);
            if (!this.remainingSends) break;
        }
    }

    private failSubscription(channelName: string, cause: unknown, receiver?: ChannelReceivers): void {
        this.failQueuedSubscription(channelName, cause, () => {
            const notifyFailed = this.commitSubscriptionState(channelName, {status: "failed", cause});
            const listeners = receiver?.events.get(SUBSCRIPTION_ERROR);
            if (!receiver || !listeners) return notifyFailed?.();
            const snapshot = listeners.snapshot();
            this.enqueueAuthorizationFailure(receiver, () => {
                this.dispatch(listeners, cause, undefined, snapshot);
                notifyFailed?.();
            });
        });
    }

    private enqueueAuthorizationFailure(receiver: ChannelReceivers, notify: () => void): void {
        if (receiver.authorizationFailures.add(notify).size === 1) this.drainAuthorizationFailures(receiver);
    }

    private drainAuthorizationFailures(receiver: ChannelReceivers): void {
        // Separate retries in the same turn share the remaining budget.
        receiver.authorizationTimer ??= setTimeout(() => {
            receiver.authorizationTimer = undefined;
            receiver.remainingFailures = AUTHORIZATION_FAILURE_BATCH_SIZE;
            if (receiver.authorizationFailures.size) this.drainAuthorizationFailures(receiver);
        }, 0);

        const queue = receiver.authorizationFailures;
        for (const publish of queue) {
            if (!receiver.remainingFailures) break;
            receiver.remainingFailures--;
            // Keep the current notification queued so synchronous retries join this loop.
            try {
                publish();
            } finally {
                queue.delete(publish);
            }
        }
    }

    private clearAuthorizationFailures(receiver: ChannelReceivers): void {
        clearTimeout(receiver.authorizationTimer);
        receiver.authorizationFailures.clear();
    }

    private failQueuedSubscription(channelName: string, cause: unknown, notify?: () => void): void {
        this.clearSubscriptionTimer(channelName);
        const queued = this.pending.detach(channelName);
        this.failures.batch(() => {
            if (queued) this.enqueueFailures(queued, "subscription-error", cause);
            notify?.();
            this.releaseReceiveChannel(channelName);
        });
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
        const transport = reconnect ? this.pusher.connection.connection : undefined;
        const listeners = receiver?.events.get(SUBSCRIPTION_ERROR);
        const snapshot = listeners?.snapshot();
        this.failSubscription(channel.name, error);
        this.rotateConnection(transport, () => {
            if (listeners) this.dispatch(listeners, error, undefined, snapshot);
        });
    }

    private rotateConnection(
        transport: Pusher["connection"]["connection"] | undefined,
        notify?: () => void
    ): void {
        if (this.disposed) return;
        // Failure listeners may already have started a replacement connection.
        const rotate = transport && transport === this.pusher.connection.connection;
        if (rotate) this.pusher.disconnect();
        try {
            notify?.();
        } finally {
            if (rotate && !this.disposed) this.pusher.connect();
        }
    }

    private observeConnection(): MemoryStream<ConnectionState> {
        const connection = this.pusher.connection;
        let unbind: Array<() => void> = [];

        const states = new ConnectionStateStream({
            _start: listener => {
                if (this.disposed) return listener._c();
                // Accept standalone reset events until the first state_change.
                let pendingState: ConnectionState | "unobserved" | undefined = "unobserved";
                unbind = [
                    this.bindConnection("state_change", ({current}: {current: ConnectionState}) => {
                        pendingState = NAMED_CONNECTION_STATES.indexOf(current) !== -1 ? current : undefined;
                        if (pendingState) states.prepareTransition(current);
                        else listener._n(current);
                    }),
                    // Publish after earlier handlers reset channels or run Pusher's subscribeAll().
                    ...NAMED_CONNECTION_STATES.map(state =>
                        this.bindConnection(state, () => {
                            // A listener added during subscribeAll() already received the connected snapshot.
                            if (state === "connected" || pendingState !== "unobserved") {
                                if (pendingState !== state) return;
                                pendingState = undefined;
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

    private bindChannelResets(): void {
        let unbindTransport: (() => void) | undefined;
        const stopWatchingTransport = () => {
            unbindTransport?.();
            unbindTransport = undefined;
        };
        const resetChannels = (cause: "transport-closed" | "sdk-reset") => {
            stopWatchingTransport();
            this.acknowledgements.reset();
            this.clearSubscriptionTimers();
            if (cause === "sdk-reset") this.abandoned.reset();
            const rosterNotifications =
                cause === "sdk-reset"
                    ? Array.from(this.channelState.memberStreams.values(), roster =>
                          this.commitRoster(roster)
                      )
                    : [];
            this.resetSubscriptionStates();
            rosterNotifications.forEach(notify => notify());
            this.channelResets$.shamefullySendNext(undefined);
        };
        const watchTransport = () => {
            stopWatchingTransport();
            const transport = this.pusher.connection.connection;
            if (!transport) return;
            unbindTransport = this.bindConnection(
                "closed",
                () => resetChannels("transport-closed"),
                transport
            );
        };
        this.bindConnection("connected", watchTransport);
        watchTransport();
        CHANNEL_RESET_STATES.forEach(state => {
            this.bindConnection(state, () => resetChannels("sdk-reset"));
        });
    }

    private channelMembers(channelName: string): MemberStream {
        const {memberStreams} = this.channelState;
        const existing = memberStreams.get(channelName);
        if (existing) return existing;

        const changes$ = this.selectEvents(channelName, [MEMBER_ADDED, MEMBER_REMOVED], false);
        const stream = changes$
            .map(event => ({channel: this.pusher.channel(channelName) as PresenceChannel, event}))
            .filter(({channel}) => channel.subscribed)
            .map<RosterUpdate>(({channel, event}) => ({
                entries: roster.entries ?? readMemberEntries(channel.members),
                prepare: event === PREPARE_ROSTER
            }));

        const roster: MemberStream = {
            stream,
            refresh: phase => changes$.shamefullySendNext(phase),
            listeners: new ListenerCollection(),
            revision: 0
        };
        memberStreams.set(channelName, roster);
        return roster;
    }

    private watchRoster(roster: MemberStream): void {
        roster.subscription = roster.stream.subscribe({
            next: update => this.commitRoster(roster, update)(),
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

    private commitRoster(roster: MemberStream, update?: RosterUpdate): () => void {
        roster.entries = update?.entries;
        const revision = ++roster.revision;
        const snapshot = roster.listeners.snapshot();
        return () =>
            this.dispatch(
                roster.listeners,
                update ?? {entries: []},
                () => roster.revision === revision,
                snapshot
            );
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
            eventNames.indexOf(SUBSCRIPTION_ERROR) !== -1
        );
    }

    private listenToChannel<T>(
        channelName: string,
        attach: (receiver: ChannelReceivers, listener: Listener<T>) => () => void,
        subscribeOnStart = true,
        receivesSubscriptionError = false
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
                if (receivesSubscriptionError && receiver.pendingError) {
                    // Deliver the buffered result once before allowing another attempt.
                    const {data} = receiver.pendingError;
                    receiver.pendingError = undefined;
                    listener.next(data);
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
        bind?: (listeners: EventListeners<T>) => () => void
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
        listeners: readonly Listener<EventWithMetadata>[],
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
        this.notifyListeners(snapshot ?? listeners.snapshot(), listener => listener.next(data), isCurrent);
    }

    private notifyListeners<T>(
        snapshot: readonly Listener<T>[],
        notify: (listener: Listener<T>) => void,
        isCurrent?: () => boolean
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
        if (receiver.channel.subscribed) return true;

        // Pusher still reports connected during the retry delay. It will subscribe registered channels on reconnect.
        const {state, connection} = this.pusher.connection;
        if (state === "connected" && !connection) return true;

        const alreadySubscribing = receiver.subscribing;
        receiver.subscribing = true;
        try {
            if (this.acknowledgements.isExpired(receiver.channel)) {
                // Acknowledgements identify only the channel, so an explicit retry needs a fresh socket.
                this.rotateConnection(connection);
            } else if (
                receiver.channel.subscriptionCancelled ||
                (state !== "connecting" && !receiver.channel.subscriptionPending)
            ) {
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
        listener: Listener<RosterUpdate>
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
        listener.next({entries: members});
    }

    private getReceiver(channelName: string, registeredChannel?: Channel): ChannelReceivers {
        const {receivers} = this.channelState;
        const existing = receivers.get(channelName);
        if (existing) return existing;

        const channel = registeredChannel ?? this.pusher.channels.add(channelName, this.pusher);
        if (channelName.startsWith("presence-")) protectMemberRoster(channel as PresenceChannel);
        this.acknowledgements.watch(channel);
        this.abandoned.reinstate(channel);
        const receiver: ChannelReceivers = {
            channel,
            events: new Map(),
            authorizationFailures: new Set(),
            remainingFailures: AUTHORIZATION_FAILURE_BATCH_SIZE,
            metadataEvents: new Map(),
            subscriptionState: Object.freeze({status: channel.subscribed ? "ready" : "joining"}),
            subscriptionListeners: new ListenerCollection()
        };
        receivers.set(channelName, receiver);
        return receiver;
    }

    private hasErrorListener<T>(listeners?: EventListeners<T>): boolean {
        // xstream defers producer teardown, so check for live downstream observers.
        return (listeners?.snapshot() ?? []).some(
            listener => listener instanceof Stream && !listener._hasNoSinks(listener, [])
        );
    }

    private bindGlobal(channelName: string, receiver: ChannelReceivers): void {
        if (receiver.unbindGlobal) return;
        receiver.unbindOutbound?.();
        receiver.unbindOutbound = undefined;
        const {channel, events} = receiver;
        const callback = (eventName: string, data: any) => {
            // Pusher supplies metadata after global callbacks, innermost event first.
            receiver.metadataEvents.get(eventName)?.capture?.();
            const membership = isMemberEvent(eventName);
            if (membership && this.acknowledgements.isExpired(channel)) return;
            const listeners = events.get(eventName);
            if (eventName === SUBSCRIPTION_ERROR) {
                receiver.pendingError =
                    receiver.subscribing && !this.hasErrorListener(listeners) ? {data} : undefined;
                this.failSubscription(channelName, data, receiver);
                return;
            }
            if (eventName === SUBSCRIPTION_SUCCEEDED) receiver.pendingError = undefined;
            if (eventName === SUBSCRIPTION_SUCCEEDED || membership) {
                const roster = this.channelState.memberStreams.get(channelName);
                if (roster) roster.entries = undefined;
                const snapshot = listeners?.snapshot();
                if (membership) {
                    // Prepare replay now, then notify active listeners in registration order.
                    roster?.refresh(PREPARE_ROSTER);
                    if (listeners) this.dispatch(listeners, data, undefined, snapshot);
                    return;
                }
                if (channel.subscribed) {
                    this.completeSubscription(channelName, channel, () => {
                        roster?.refresh();
                        if (listeners) this.dispatch(listeners, data, undefined, snapshot);
                    });
                    return;
                }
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
            this.retainAfterTrigger.has(channelName) ||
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
        this.clearAuthorizationFailures(receiver);
        receivers.delete(channelName);
        this.unsubscribeIfUnused(channelName, receiver.channel);
    }

    private unsubscribeIfUnused(channelName: string, receiverChannel?: Channel): void {
        const {receivers, outboundChannels} = this.channelState;
        if (receivers.has(channelName) || outboundChannels.has(channelName)) return;

        const channel = receiverChannel ?? this.pusher.channel(channelName);
        if (channel) this.authorization?.cancelKeyRefresh(channel);
        if (receiverChannel && this.pusher.channel(channelName) !== receiverChannel) return;
        if (channel) this.acknowledgements.prepareForUnsubscribe(channel);
        if (channel?.subscriptionPending) {
            // Pusher can remove the channel immediately if no subscribe frame was sent.
            if (this.authorization?.cancelInitial(channel)) channel.subscriptionPending = false;
            else return this.abandoned.cancel(channel);
        }
        this.pusher.unsubscribe(channelName);
    }
}

interface ChannelState {
    receivers: Map<string, ChannelReceivers>;
    memberStreams: Map<string, MemberStream>;
    outboundChannels: Set<string>;
}

interface SendErrorStream {
    latest?: SendError;
    selectors: SnapshotSet<{listener: Listener<SendError>; selector: SendErrorSelector}>;
}

interface RosterUpdate {
    entries: Member[];
    prepare?: boolean;
}

interface MemberStream {
    refresh: (phase?: typeof PREPARE_ROSTER) => void;
    listeners: ListenerCollection<RosterUpdate>;
    stream: Stream<RosterUpdate>;
    subscription?: Subscription;
    entries?: Member[] | undefined;
    revision: number;
}

interface ChannelReceivers {
    channel: Channel;
    events: ChannelListeners;
    authorizationFailures: Set<() => void>;
    authorizationTimer?: ReturnType<typeof setTimeout> | undefined;
    remainingFailures: number;
    metadataEvents: ChannelListeners<EventWithMetadata>;
    subscriptionState: SubscriptionState;
    subscriptionListeners: ListenerCollection<SubscriptionState>;
    unbindGlobal?: (() => void) | undefined;
    unbindOutbound?: (() => void) | undefined;
    subscribing?: boolean | undefined;
    pendingError?: {data: any} | undefined;
}

class EventListeners<T> extends ListenerCollection<T> {
    public capture?: () => void;
    public unbind?: (() => void) | undefined;
}

type ChannelListeners<T = any> = Map<string, EventListeners<T>>;
