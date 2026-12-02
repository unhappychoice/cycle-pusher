import Pusher, {PresenceChannel} from "pusher-js";
import Stream, {Listener, MemoryStream} from "xstream";
import {ConnectionState, Member, PayloadInput, PusherSource} from "./interfaces";
import {isolatePusherSink, isolatePusherSource} from "./isolation";
import {MEMBER_ADDED, MEMBER_REMOVED, SUBSCRIPTION_SUCCEEDED, toMembers} from "./members";

type ChannelListeners = Map<string, Set<Listener<any>>>;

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
        const events = this.bindChannel(channelName);
        let activeListener: Listener<any>;

        return Stream.create({
            start(listener) {
                activeListener = listener;
                const listeners = events.get(eventName) || new Set<Listener<any>>();
                listeners.add(listener);
                events.set(eventName, listeners);
            },
            stop() {
                const listeners = events.get(eventName);
                if (!listeners) return;
                listeners.delete(activeListener);
                if (listeners.size === 0) events.delete(eventName);
            }
        });
    }

    public selectMembers(channelName: string): Stream<Member[]> {
        if (!channelName.startsWith("presence-")) {
            throw new Error(`Cannot select members of "${channelName}". A presence channel is required.`);
        }

        const changes$ = Stream.merge(
            this.select(channelName, SUBSCRIPTION_SUCCEEDED),
            this.selectMemberAdded(channelName),
            this.selectMemberRemoved(channelName)
        );

        return Stream.merge(changes$, this.alreadySubscribed(channelName))
            .map(() => toMembers((this.pusher.channel(channelName) as PresenceChannel).members))
            .remember();
    }

    public selectMemberAdded(channelName: string): Stream<Member> {
        return this.select(channelName, MEMBER_ADDED);
    }

    public selectMemberRemoved(channelName: string): Stream<Member> {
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

    private alreadySubscribed(channelName: string): Stream<any> {
        return Stream.of(null).filter(() => this.pusher.channel(channelName).subscribed);
    }

    private bindChannel(channelName: string): ChannelListeners {
        const existing = this.subscriptions.get(channelName);
        if (existing) return existing;

        const events: ChannelListeners = new Map();
        const channel = this.pusher.subscribe(channelName);
        channel.bind_global((eventName: string, data: any) => {
            const listeners = events.get(eventName);
            if (listeners) Array.from(listeners).forEach(listener => listener.next(data));
        });

        this.subscriptions.set(channelName, events);
        return events;
    }
}
