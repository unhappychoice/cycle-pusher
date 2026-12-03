import Pusher, {PresenceChannel} from "pusher-js";
import Stream, {Listener} from "xstream";
import {Member, PayloadInput, PusherSource} from "./interfaces";
import {isolatePusherSink, isolatePusherSource} from "./isolation";
import {MEMBER_ADDED, MEMBER_REMOVED, SUBSCRIPTION_SUCCEEDED, toMembers} from "./members";

type ChannelListeners = Map<string, readonly Listener<any>[]>;

export class MainPusherSource implements PusherSource {
    private pusher: Pusher;
    private subscriptions = new Map<string, ChannelListeners>();
    private channelResets$: Stream<void>;

    constructor(pusher: Pusher) {
        this.pusher = pusher;
        this.channelResets$ = this.observeChannelResets();
    }

    public select(channelName: string, eventName: string): Stream<any> {
        return this.selectEvent(this.bindChannel(channelName), eventName);
    }

    public selectMembers(channelName: string): Stream<Member[]> {
        if (!channelName.startsWith("presence-")) {
            throw new Error(`Cannot select members of "${channelName}". A presence channel is required.`);
        }

        const events = this.bindChannel(channelName);
        const changes$ = Stream.merge(
            this.selectEvent(events, SUBSCRIPTION_SUCCEEDED),
            this.selectEvent(events, MEMBER_ADDED),
            this.selectEvent(events, MEMBER_REMOVED)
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

    private bindChannel(channelName: string): ChannelListeners {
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
