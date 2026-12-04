import Pusher, {Channel, PresenceChannel} from "pusher-js";
import Stream, {Listener, MemoryStream, Subscription} from "xstream";
import {ConnectionState, EventWithMetadata, Member, PayloadInput, PusherSource} from "./interfaces";
import {isolatePusherSink, isolatePusherSource} from "./isolation";
import {
    isMemberEvent,
    MEMBER_ADDED,
    MEMBER_REMOVED,
    SUBSCRIPTION_SUCCEEDED,
    toMember,
    toMembers
} from "./members";

interface EventListeners<T> {
    active: Set<Listener<T>>;
    snapshot?: readonly Listener<T>[];
    unbind?: () => void;
}

type ChannelListeners<T = any> = Map<string, EventListeners<T>>;
const SUBSCRIPTION_ERROR = "pusher:subscription_error";

export class MainPusherSource implements PusherSource {
    private connectionState$: MemoryStream<ConnectionState>;
    private pusher: Pusher;
    private subscriptions = new Map<string, {events: ChannelListeners; unbind: () => void}>();
    private channelResets$: Stream<void>;
    private pendingErrors = new Map<string, any>();
    private subscribing = new Set<string>();
    private metadataListeners = new Map<Channel, ChannelListeners<EventWithMetadata>>();
    private disposed = false;
    private memberStreams = new Map<string, Stream<Member[]>>();

    constructor(
        pusher: Pusher,
        private sinkSubscription?: Subscription
    ) {
        this.pusher = pusher;
        this.connectionState$ = this.observeConnection();
        this.channelResets$ = this.observeChannelResets();
    }

    public connectionState(): MemoryStream<ConnectionState> {
        return this.connectionState$;
    }

    public dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.sinkSubscription?.unsubscribe();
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
        this.channelResets$.shamefullySendComplete();
        // Cancel xstream's deferred stop if the last listener just unsubscribed.
        this.connectionState$.addListener({});
        this.connectionState$.shamefullySendComplete();
        this.unregisterClient();
        this.pusher.disconnect();
        groups.forEach(group => group.active.forEach(listener => listener.complete()));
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

    private observeConnection(): MemoryStream<ConnectionState> {
        const connection = this.pusher.connection;
        let onStateChange: ((change: {current: ConnectionState}) => void) | undefined;

        return Stream.createWithMemory<ConnectionState>({
            start: listener => {
                if (this.disposed) return listener.complete();
                onStateChange = ({current}) => listener.next(current);
                connection.bind("state_change", onStateChange);
                listener.next(connection.state as ConnectionState);
            },
            stop: () => {
                if (onStateChange) connection.unbind("state_change", onStateChange);
                onStateChange = undefined;
            }
        });
    }

    private observeChannelResets(): Stream<void> {
        const resetEvents = ["connecting", "disconnected"];
        let reset: () => void;

        return Stream.create<void>({
            start: listener => {
                reset = () => listener.next(undefined);
                resetEvents.forEach(event => this.pusher.connection.bind(event, reset));
            },
            stop: () => resetEvents.forEach(event => this.pusher.connection.unbind(event, reset))
        });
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
        )
            .map(() => this.pusher.channel(channelName) as PresenceChannel)
            .filter(channel => channel.subscribed)
            .map(channel => toMembers(channel.members));

        const members$ = Stream.merge(
            this.channelResets$.map((): Member[] => []),
            changes$
        );
        this.memberStreams.set(channelName, members$);
        return members$;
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
        const events = this.subscriptions.get(channelName)?.events ?? this.bindChannelEvents(channelName);
        this.subscribe(channelName);
        return events;
    }

    private bindChannelEvents(channelName: string): ChannelListeners {
        const events: ChannelListeners = new Map();
        const channel = this.pusher.channels.add(channelName, this.pusher);
        const handler = (eventName: string, data: any) => {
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
