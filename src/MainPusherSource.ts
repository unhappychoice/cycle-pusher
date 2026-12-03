import Pusher, {PresenceChannel} from "pusher-js";
import Stream, {Listener} from "xstream";
import {Member, PayloadInput, PusherSource} from "./interfaces";
import {isolatePusherSink, isolatePusherSource} from "./isolation";
import {MEMBER_ADDED, MEMBER_REMOVED, SUBSCRIPTION_SUCCEEDED, toMembers} from "./members";

type ChannelListeners = Map<string, Set<Listener<any>>>;

export class MainPusherSource implements PusherSource {
    private pusher: Pusher;
    private subscriptions = new Map<string, ChannelListeners>();
    private memberStreams = new Map<string, Stream<Member[]>>();

    constructor(pusher: Pusher) {
        this.pusher = pusher;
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

        const members$ = this.channelMembers(channelName);
        let unsubscribe: () => void;
        return Stream.createWithMemory<Member[]>({
            start: listener => {
                let starting = true;
                const subscription = members$.subscribe({
                    next: members => {
                        if (!starting || this.pusher.channel(channelName).subscribed) {
                            listener.next(members.map(member => ({...member})));
                        }
                    }
                });
                starting = false;
                unsubscribe = () => subscription.unsubscribe();
            },
            stop: () => unsubscribe()
        });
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

    private channelMembers(channelName: string): Stream<Member[]> {
        const existing$ = this.memberStreams.get(channelName);
        if (existing$) return existing$;

        const changes$ = Stream.merge(
            this.select(channelName, SUBSCRIPTION_SUCCEEDED),
            this.selectMemberAdded(channelName),
            this.selectMemberRemoved(channelName)
        );
        const members$ = Stream.merge(changes$, this.alreadySubscribed(channelName))
            .map(() => toMembers((this.pusher.channel(channelName) as PresenceChannel).members))
            .remember();

        this.memberStreams.set(channelName, members$);
        return members$;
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
