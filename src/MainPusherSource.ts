import Pusher, {Channel, PresenceChannel} from "pusher-js";
import Stream, {Listener, Subscription} from "xstream";
import {EventWithMetadata, Member, PayloadInput, PusherSource, SendError, SendFailure} from "./interfaces";
import {isolatePusherSink, isolatePusherSource} from "./isolation";
import {
    isMemberEvent,
    MEMBER_ADDED,
    MEMBER_REMOVED,
    SUBSCRIPTION_SUCCEEDED,
    toMember,
    toMembers
} from "./members";

declare function setTimeout(callback: () => void, delay: number): unknown;
declare const console: {error(message: string, error: unknown): void};

const UNAVAILABLE_STATES = ["unavailable", "failed", "disconnected"];

interface EventListeners<T> {
    active: Set<Listener<T>>;
    snapshot?: readonly Listener<T>[];
    unbind?: () => void;
}

type ChannelListeners<T = any> = Map<string, EventListeners<T>>;
const SUBSCRIPTION_ERROR = "pusher:subscription_error";

export class MainPusherSource implements PusherSource {
    private pusher: Pusher;
    private failedSubscriptions = new Set<string>();
    private pending = new Map<string, PayloadInput[]>();
    private draining = new Set<string>();
    private sendErrors = new Map<string, Stream<SendError>>();
    private reportingSendError = false;
    private subscriptions = new Map<string, {events: ChannelListeners; unbind: () => void}>();
    private connectionUnbind: Array<() => void> = [];
    private sinkSubscription?: Subscription;
    private pendingErrors = new Map<string, any>();
    private subscribing = new Set<string>();
    private metadataListeners = new Map<Channel, ChannelListeners<EventWithMetadata>>();
    private disposed = false;
    private memberStreams = new Map<string, Stream<Member[]>>();

    constructor(
        pusher: Pusher,
        private readonly onSendFailure?: (failure: SendFailure) => void
    ) {
        this.pusher = pusher;
        ["connecting", "disconnected"].forEach(state => {
            this.bindConnection(state, () => this.failedSubscriptions.clear());
        });
        UNAVAILABLE_STATES.forEach(state => {
            this.bindConnection(state, () => this.failPending(state));
        });
    }

    /** @internal */
    public attachSink(subscription: Subscription): void {
        this.sinkSubscription = subscription;
    }

    public dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.sinkSubscription?.unsubscribe();
        this.connectionUnbind.forEach(unbind => unbind());
        this.connectionUnbind.length = 0;
        this.pending.clear();
        this.failedSubscriptions.clear();
        const sendErrors = [...this.sendErrors.values()];
        this.sendErrors.clear();
        const subscriptions = Array.from(this.subscriptions.values());
        const eventMaps = [...subscriptions.map(({events}) => events), ...this.metadataListeners.values()];
        this.subscriptions.clear();
        this.pendingErrors.clear();
        this.metadataListeners.clear();
        this.memberStreams.clear();
        subscriptions.forEach(({unbind}) => unbind());
        const groups = eventMaps.reduce<Array<EventListeners<any> | EventListeners<EventWithMetadata>>>(
            (groups, events) => {
                groups.push(...events.values());
                events.clear();
                return groups;
            },
            []
        );
        groups.forEach(group => group.unbind?.());
        this.unregisterClient();
        this.pusher.disconnect();
        groups.forEach(group => group.active.forEach(listener => listener.complete()));
        sendErrors.forEach(errors => errors.shamefullySendComplete());
    }

    public select(channelName: string, eventName: string): Stream<any> {
        if (this.disposed) return Stream.empty();
        const events = this.bindChannel(channelName);
        const events$ = this.selectEvent(events, eventName, undefined, listener => {
            if (eventName === SUBSCRIPTION_ERROR && this.pendingErrors.has(channelName)) {
                const data = this.pendingErrors.get(channelName);
                this.pendingErrors.delete(channelName);
                listener.next(data);
            }
        });
        return isMemberEvent(eventName) ? events$.map(toMember) : events$;
    }

    public selectWithMetadata(channelName: string, eventName: string): Stream<EventWithMetadata> {
        if (this.disposed) return Stream.empty();
        this.validateChannelName(channelName);
        this.ensureChannelEvents(channelName);
        const channel = this.subscribe(channelName);
        let events = this.metadataListeners.get(channel);
        if (!events) {
            events = new Map();
            this.metadataListeners.set(channel, events);
        }

        return this.selectEvent(events, eventName, emit => {
            if (channelName.startsWith("private-encrypted-")) {
                // Pusher's event-specific callbacks omit falsy decrypted data.
                const callback = (name: string, data: any) => {
                    if (name === eventName) emit({data, metadata: {}});
                };
                channel.bind_global(callback);
                return () => channel.unbind_global(callback);
            }

            const callback = (data: any, metadata?: EventWithMetadata["metadata"]) => {
                const userId = metadata?.user_id;
                emit({data, metadata: userId === undefined ? {} : {user_id: userId}});
            };
            channel.bind(eventName, callback);
            return () => channel.unbind(eventName, callback);
        });
    }

    public selectSendErrors(channelName: string): Stream<SendError> {
        if (this.disposed) return Stream.empty();
        const existing = this.sendErrors.get(channelName);
        if (existing) return existing;

        const errors = Stream.createWithMemory<SendError>({
            start: listener => {
                if (this.disposed) listener.complete();
            },
            stop() {}
        });
        this.sendErrors.set(channelName, errors);
        return errors;
    }

    public send(payload: PayloadInput): void {
        const channel = this.pusher.channel(payload.channelName);
        const queued = this.pending.get(payload.channelName);
        if (!channel || typeof channel.trigger !== "function") {
            this.report({payload, reason: "channel-not-registered"});
        } else if (this.connectionUnavailable()) {
            this.report({payload, reason: "connection-unavailable", cause: this.pusher.connection.state});
        } else if (
            this.pusher.connection.state === "connected" &&
            !channel.subscribed &&
            !channel.subscriptionPending &&
            this.failedSubscriptions.has(payload.channelName)
        ) {
            this.report({payload, reason: "subscription-error"});
        } else {
            const snapshot = {...payload};
            if (queued) queued.push(snapshot);
            else this.pending.set(payload.channelName, [snapshot]);
            this.drain(channel, payload.channelName);
        }
    }

    public selectMembers(channelName: string): Stream<Member[]> {
        this.requirePresenceChannel(channelName);

        if (this.disposed) return Stream.empty();
        const events = this.bindChannel(channelName);
        const members$ = this.channelMembers(channelName, events);
        let rosterListener: Listener<Member[]> | undefined;
        return Stream.createWithMemory<Member[]>({
            start: listener => {
                if (this.disposed) return listener.complete();
                rosterListener = {
                    next: members => listener.next(members.map(toMember)),
                    error: error => listener.error(error),
                    complete: () => listener.complete()
                };
                members$.addListener(rosterListener);
                this.emitInitialMembers(channelName, listener);
            },
            stop: () => {
                if (rosterListener) members$.removeListener(rosterListener);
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
        return isolatePusherSource(source, scope);
    }

    private bindConnection(state: string, handler: () => void): void {
        const connection = this.pusher.connection;
        connection.bind(state, handler);
        this.connectionUnbind.push(() => connection.unbind(state, handler));
    }

    private trigger(channel: Channel, payload: PayloadInput): void {
        let accepted: boolean;
        try {
            accepted = channel.trigger(payload.eventName, payload.data);
        } catch (cause) {
            this.report({payload, reason: "trigger-error", cause});
            return;
        }
        if (accepted === false) this.report({payload, reason: "trigger-rejected"});
    }

    private report(error: SendError): void {
        if (this.disposed) return;
        if (this.reportingSendError) {
            setTimeout(() => this.report(error), 0);
            return;
        }

        this.reportingSendError = true;
        try {
            this.emitSendError(error);
            this.reportSendFailure(error);
        } finally {
            this.reportingSendError = false;
        }
    }

    private emitSendError(error: SendError): void {
        try {
            this.selectSendErrors(error.payload.channelName).shamefullySendNext(error);
        } catch (cause) {
            console.error("Pusher send error listener threw", cause);
        }
    }

    private connectionUnavailable(): boolean {
        return UNAVAILABLE_STATES.indexOf(this.pusher.connection.state) !== -1;
    }

    private failPending(state: string): void {
        const pending = this.pending;
        this.pending = new Map();
        pending.forEach(queue =>
            queue.forEach(payload => this.report({payload, reason: "connection-unavailable", cause: state}))
        );
    }

    private drain(channel: Channel, channelName: string): void {
        const queued = this.pending.get(channelName);
        if (!queued || this.draining.has(channelName) || !this.canSend(channel)) return;

        this.draining.add(channelName);
        try {
            const batchSize = queued.length;
            for (let sent = 0; sent < batchSize && this.pending.get(channelName) === queued; sent++) {
                if (!this.canSend(channel)) break;
                this.trigger(channel, queued.shift()!);
            }
        } finally {
            if (this.pending.get(channelName) === queued && !queued.length) this.pending.delete(channelName);
            this.continueDrain(channel, channelName);
        }
    }

    private canSend(channel: Channel): boolean {
        return this.pusher.connection.state === "connected" && channel.subscribed;
    }

    private continueDrain(channel: Channel, channelName: string): void {
        if (!this.pending.has(channelName) || !this.canSend(channel)) {
            this.draining.delete(channelName);
            return;
        }

        setTimeout(() => {
            this.draining.delete(channelName);
            this.drain(channel, channelName);
        }, 0);
    }

    private failSubscription(channelName: string, cause: unknown): void {
        this.failedSubscriptions.add(channelName);
        const queued = this.pending.get(channelName) || [];
        this.pending.delete(channelName);
        queued.forEach(payload => this.report({payload, reason: "subscription-error", cause}));
    }

    private reportSendFailure({payload, reason, cause}: SendError): void {
        switch (reason) {
            case "channel-not-registered":
                this.onSendFailure?.({payload, reason: "channel-not-found"});
                break;
            case "trigger-rejected":
                this.onSendFailure?.({payload, reason});
                break;
            case "trigger-error":
                this.onSendFailure?.({payload, reason, error: cause});
                break;
        }
    }

    private unregisterClient(): void {
        const remove = () => {
            const index = Pusher.instances.indexOf(this.pusher);
            if (index !== -1) Pusher.instances.splice(index, 1);
        };
        if (!Pusher.isReady) return remove();

        // ready() sets isReady before iterating over the registry.
        void Promise.resolve().then(() => {
            remove();
            if (this.pusher.connection.state !== "disconnected") this.pusher.disconnect();
        });
    }

    private channelMembers(channelName: string, events: ChannelListeners): Stream<Member[]> {
        const existing$ = this.memberStreams.get(channelName);
        if (existing$) return existing$;

        const changes$ = Stream.merge(
            this.selectEvent(events, SUBSCRIPTION_SUCCEEDED),
            this.selectEvent(events, MEMBER_ADDED),
            this.selectEvent(events, MEMBER_REMOVED)
        ).map(() => this.readMembers(channelName));

        this.memberStreams.set(channelName, changes$);
        return changes$;
    }

    private requirePresenceChannel(channelName: string): void {
        if (!channelName.startsWith("presence-")) {
            throw new Error(`Cannot select members of "${channelName}". A presence channel is required.`);
        }
    }

    private selectEvent<T>(
        events: ChannelListeners<T>,
        eventName: string,
        bind?: (emit: (data: T) => void) => () => void,
        onFirstListener?: (listener: Listener<T>) => void
    ): Stream<T> {
        let activeListener: Listener<T>;

        return Stream.create({
            start: listener => {
                if (this.disposed) return listener.complete();
                activeListener = listener;
                const existing = events.get(eventName);
                if (existing) {
                    existing.active.add(listener);
                    existing.snapshot = undefined;
                    return;
                }

                const listeners: EventListeners<T> = {active: new Set([listener])};
                events.set(eventName, listeners);
                listeners.unbind = bind?.(data => this.dispatch(listeners, data));
                onFirstListener?.(listener);
            },
            stop() {
                const listeners = events.get(eventName);
                if (!listeners) return;
                listeners.active.delete(activeListener);
                listeners.snapshot = undefined;
                if (listeners.active.size === 0) {
                    events.delete(eventName);
                    listeners.unbind?.();
                }
            }
        });
    }

    private emitInitialMembers(channelName: string, listener: Listener<Member[]>): void {
        let members: Member[];
        try {
            if (!this.pusher.channel(channelName).subscribed) return;
            members = this.readMembers(channelName);
        } catch (error) {
            listener.error(error);
            return;
        }
        listener.next(members);
    }

    private readMembers(channelName: string): Member[] {
        return toMembers((this.pusher.channel(channelName) as PresenceChannel).members);
    }

    private validateChannelName(channelName: string): void {
        if (channelName in Object.prototype) {
            throw new Error(
                `Invalid channel name "${channelName}": it conflicts with an inherited property.`
            );
        }
    }

    private subscribe(channelName: string): Channel {
        const alreadySubscribing = this.subscribing.has(channelName);
        this.subscribing.add(channelName);
        try {
            return this.pusher.subscribe(channelName);
        } finally {
            if (!alreadySubscribing) this.subscribing.delete(channelName);
        }
    }

    private bindChannel(channelName: string): ChannelListeners {
        this.validateChannelName(channelName);
        const events = this.ensureChannelEvents(channelName);
        this.subscribe(channelName);
        return events;
    }

    private ensureChannelEvents(channelName: string): ChannelListeners {
        return this.subscriptions.get(channelName)?.events ?? this.bindChannelEvents(channelName);
    }

    private bindChannelEvents(channelName: string): ChannelListeners {
        const events: ChannelListeners = new Map();
        const channel = this.pusher.channels.add(channelName, this.pusher);
        const handler = (eventName: string, data: any) => {
            if (eventName === SUBSCRIPTION_SUCCEEDED) {
                this.failedSubscriptions.delete(channelName);
                this.drain(channel, channelName);
            } else if (eventName === SUBSCRIPTION_ERROR) {
                this.failSubscription(channelName, data);
            }
            const listeners = events.get(eventName);
            if (eventName === SUBSCRIPTION_ERROR && !listeners && this.subscribing.has(channelName)) {
                if (!this.pendingErrors.has(channelName)) this.pendingErrors.set(channelName, data);
                return;
            }
            if (eventName === SUBSCRIPTION_ERROR || eventName === SUBSCRIPTION_SUCCEEDED) {
                this.pendingErrors.delete(channelName);
            }
            if (!listeners) return;
            this.dispatch(listeners, data);
        };
        channel.bind_global(handler);

        this.subscriptions.set(channelName, {events, unbind: () => channel.unbind_global(handler)});
        return events;
    }

    private dispatch<T>(listeners: EventListeners<T>, data: T): void {
        const snapshot = (listeners.snapshot ??= [...listeners.active]);
        snapshot.forEach(listener => {
            if (!this.disposed) listener.next(data);
        });
    }
}
