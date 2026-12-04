import Pusher, {PresenceChannel} from "pusher-js";
import Stream, {Listener, MemoryStream} from "xstream";
import {ConnectionState, Member, PayloadInput, PusherSource} from "./interfaces";
import {isolatePusherSink, isolatePusherSource} from "./isolation";
import {
    isMemberEvent,
    MEMBER_ADDED,
    MEMBER_REMOVED,
    SUBSCRIPTION_SUCCEEDED,
    toMember,
    toMembers
} from "./members";

interface EventListeners {
    active: Set<Listener<any>>;
    snapshot?: readonly Listener<any>[];
}

type ChannelListeners = Map<string, EventListeners>;

export class MainPusherSource implements PusherSource {
    private connectionState$: MemoryStream<ConnectionState>;
    private pusher: Pusher;
    private subscriptions = new Map<string, ChannelListeners>();
    private memberStreams = new Map<string, Stream<Member[]>>();

    constructor(pusher: Pusher) {
        this.pusher = pusher;
        this.connectionState$ = this.observeConnection();
    }

    public connectionState(): MemoryStream<ConnectionState> {
        return this.connectionState$;
    }

    public select(channelName: string, eventName: string): Stream<any> {
        const events$ = this.selectEvent(this.bindChannel(channelName), eventName);
        return isMemberEvent(eventName) ? events$.map(toMember) : events$;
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

    private selectEvent(events: ChannelListeners, eventName: string): Stream<any> {
        let activeListener: Listener<any>;

        return Stream.create({
            start(listener) {
                activeListener = listener;
                let listeners = events.get(eventName);
                if (!listeners) {
                    listeners = {active: new Set()};
                    events.set(eventName, listeners);
                }
                listeners.active.add(listener);
                listeners.snapshot = undefined;
            },
            stop() {
                const listeners = events.get(eventName);
                if (!listeners) return;
                listeners.active.delete(activeListener);
                listeners.snapshot = undefined;
                if (listeners.active.size === 0) events.delete(eventName);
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

    private bindChannel(channelName: string): ChannelListeners {
        if (channelName in Object.prototype) {
            throw new Error(
                `Invalid channel name "${channelName}": it conflicts with an inherited property.`
            );
        }

        const channel = this.pusher.subscribe(channelName);
        const existing = this.subscriptions.get(channelName);
        if (existing) return existing;

        const events: ChannelListeners = new Map();
        channel.bind_global((eventName: string, data: any) => {
            const listeners = events.get(eventName);
            if (!listeners) return;
            const snapshot = (listeners.snapshot ??= [...listeners.active]);
            snapshot.forEach(listener => listener.next(data));
        });

        this.subscriptions.set(channelName, events);
        return events;
    }
}
