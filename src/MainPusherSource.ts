import Pusher, {PresenceChannel} from "pusher-js";
import Stream, {Listener} from "xstream";
import {Member, PayloadInput, PusherSource} from "./interfaces";
import {isolatePusherSink, isolatePusherSource} from "./isolation";
import {MEMBER_ADDED, MEMBER_REMOVED, SUBSCRIPTION_SUCCEEDED, toMembers} from "./members";

type ChannelListeners = Map<string, Set<Listener<any>>>;

export class MainPusherSource implements PusherSource {
    private pusher: Pusher;
    private subscriptions = new Map<string, ChannelListeners>();
    private channelResets$: Stream<void>;

    constructor(pusher: Pusher) {
        this.pusher = pusher;
        this.channelResets$ = this.observeChannelResets();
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

        const snapshots$ = Stream.merge(changes$, Stream.of(null))
            .map(() => this.pusher.channel(channelName) as PresenceChannel)
            .filter(channel => channel.subscribed)
            .map(channel => toMembers(channel.members));

        return Stream.merge(
            this.channelResets$.map((): Member[] => []),
            snapshots$
        ).remember();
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
