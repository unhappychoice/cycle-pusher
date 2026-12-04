import Pusher, {PresenceChannel} from "pusher-js";
import Stream, {Listener, MemoryStream} from "xstream";
import {ConnectionState, Member, PayloadInput, PusherSource} from "./interfaces";
import {isolatePusherSink, isolatePusherSource} from "./isolation";
import {MEMBER_ADDED, MEMBER_REMOVED, SUBSCRIPTION_SUCCEEDED, toMembers} from "./members";

type ChannelListeners = Map<string, readonly Listener<any>[]>;

export class MainPusherSource implements PusherSource {
    private connectionState$: MemoryStream<ConnectionState>;
    private pusher: Pusher;
    private subscriptions = new Map<string, ChannelListeners>();

    constructor(pusher: Pusher) {
        this.pusher = pusher;
        this.connectionState$ = this.observeConnection();
    }

    public connectionState(): MemoryStream<ConnectionState> {
        return this.connectionState$;
    }

    public select(channelName: string, eventName: string): Stream<any> {
        return this.selectEvent(this.bindChannel(channelName), eventName);
    }

    public selectMembers(channelName: string): Stream<Member[]> {
        this.requirePresenceChannel(channelName);

        const events = this.bindChannel(channelName);
        const changes$ = Stream.merge(
            this.selectEvent(events, SUBSCRIPTION_SUCCEEDED),
            this.selectEvent(events, MEMBER_ADDED),
            this.selectEvent(events, MEMBER_REMOVED)
        );

        return Stream.merge(changes$, this.alreadySubscribed(channelName))
            .map(() => toMembers((this.pusher.channel(channelName) as PresenceChannel).members))
            .remember();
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
                const listeners = events.get(eventName);
                events.set(eventName, listeners ? [...listeners, listener] : [listener]);
            },
            stop() {
                const listeners = events.get(eventName);
                if (!listeners) return;
                const remaining = listeners.filter(listener => listener !== activeListener);
                if (remaining.length === 0) events.delete(eventName);
                else events.set(eventName, remaining);
            }
        });
    }

    private alreadySubscribed(channelName: string): Stream<any> {
        return Stream.of(null).filter(() => this.pusher.channel(channelName).subscribed);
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
            if (listeners) listeners.forEach(listener => listener.next(data));
        });

        this.subscriptions.set(channelName, events);
        return events;
    }
}
