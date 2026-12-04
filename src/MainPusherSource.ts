import Pusher, {Channel, PresenceChannel} from "pusher-js";
import Stream, {Listener, MemoryStream} from "xstream";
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
    private subscriptions = new Map<string, ChannelListeners>();
    private pendingErrors = new Map<string, any>();
    private subscribing = new Set<string>();
    private metadataListeners = new WeakMap<Channel, ChannelListeners<EventWithMetadata>>();
    private memberStreams = new Map<string, Stream<Member[]>>();

    constructor(pusher: Pusher) {
        this.pusher = pusher;
        this.connectionState$ = this.observeConnection();
    }

    public connectionState(): MemoryStream<ConnectionState> {
        return this.connectionState$;
    }

    public select(channelName: string, eventName: string): Stream<any> {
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

        const events = this.bindChannel(channelName);
        const members$ = this.channelMembers(channelName, events);
        let rosterListener: Listener<Member[]>;
        return Stream.createWithMemory<Member[]>({
            start: listener => {
                rosterListener = {
                    next: members => listener.next(members.map(toMember)),
                    error: error => listener.error(error),
                    complete: () => listener.complete()
                };
                members$.addListener(rosterListener);
                this.emitInitialMembers(channelName, listener);
            },
            stop: () => members$.removeListener(rosterListener)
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
        let listener: Listener<ConnectionState>;
        const onStateChange = ({current}: {current: ConnectionState}) => listener.next(current);

        return Stream.createWithMemory<ConnectionState>({
            start: nextListener => {
                listener = nextListener;
                connection.bind("state_change", onStateChange);
                listener.next(connection.state as ConnectionState);
            },
            stop: () => connection.unbind("state_change", onStateChange)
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
        const events = this.subscriptions.get(channelName) ?? this.bindChannelEvents(channelName);
        this.subscribe(channelName);
        return events;
    }

    private bindChannelEvents(channelName: string): ChannelListeners {
        const events: ChannelListeners = new Map();
        const channel = this.pusher.channels.add(channelName, this.pusher);
        channel.bind_global((eventName: string, data: any) => {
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
        });

        this.subscriptions.set(channelName, events);
        return events;
    }

    private dispatch<T>(listeners: EventListeners<T>, data: T): void {
        const snapshot = (listeners.snapshot ??= [...listeners.active]);
        snapshot.forEach(listener => listener.next(data));
    }
}
