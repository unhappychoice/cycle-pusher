import Pusher, {PresenceChannel} from "pusher-js";
import Stream, {Listener, Subscription} from "xstream";
import {Member, PayloadInput, PusherSource} from "./interfaces";
import {isolatePusherSink, isolatePusherSource} from "./isolation";
import {MEMBER_ADDED, MEMBER_REMOVED, SUBSCRIPTION_SUCCEEDED, toMembers} from "./members";

type ChannelListeners = Map<string, Set<Listener<any>>>;

export class MainPusherSource implements PusherSource {
    private pusher: Pusher;
    private subscriptions = new Map<string, {events: ChannelListeners; unbind: () => void}>();
    private disposed = false;

    constructor(
        pusher: Pusher,
        private sinkSubscription?: Subscription
    ) {
        this.pusher = pusher;
    }

    public dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.sinkSubscription?.unsubscribe();
        const subscriptions = Array.from(this.subscriptions.values());
        this.subscriptions.clear();
        subscriptions.forEach(({unbind}) => unbind());
        this.unregisterClient();
        this.pusher.disconnect();
        subscriptions.forEach(({events}) => {
            events.forEach(group => Array.from(group).forEach(listener => listener.complete()));
            events.clear();
        });
    }

    public select(channelName: string, eventName: string): Stream<any> {
        if (this.disposed) return Stream.empty();
        const events = this.bindChannel(channelName);
        let activeListener: Listener<any>;

        return Stream.create({
            start: listener => {
                if (this.disposed) return listener.complete();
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

    private alreadySubscribed(channelName: string): Stream<any> {
        return Stream.of(null).filter(() => !this.disposed && this.pusher.channel(channelName).subscribed);
    }

    private bindChannel(channelName: string): ChannelListeners {
        const existing = this.subscriptions.get(channelName);
        if (existing) return existing.events;

        const events: ChannelListeners = new Map();
        const channel = this.pusher.subscribe(channelName);
        const handler = (eventName: string, data: any) => {
            const listeners = events.get(eventName);
            if (listeners) {
                Array.from(listeners).forEach(listener => {
                    if (!this.disposed) listener.next(data);
                });
            }
        };
        channel.bind_global(handler);

        this.subscriptions.set(channelName, {events, unbind: () => channel.unbind_global(handler)});
        return events;
    }
}
