import Pusher, {PresenceChannel} from "pusher-js";
import Stream, {Listener, Subscription} from "xstream";
import {Member, PayloadInput, PusherSource} from "./interfaces";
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
    private pusher: Pusher;
    private subscriptions = new Map<string, {events: ChannelListeners; unbind: () => void}>();
    private disposed = false;
    private memberStreams = new Map<string, Stream<Member[]>>();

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
        this.memberStreams.clear();
        subscriptions.forEach(({unbind}) => unbind());
        this.unregisterClient();
        this.pusher.disconnect();
        subscriptions.forEach(({events}) => {
            events.forEach(group => group.active.forEach(listener => listener.complete()));
            events.clear();
        });
    }

    public select(channelName: string, eventName: string): Stream<any> {
        if (this.disposed) return Stream.empty();
        const events$ = this.selectEvent(this.bindChannel(channelName), eventName);
        return isMemberEvent(eventName) ? events$.map(toMember) : events$;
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

    private selectEvent(events: ChannelListeners, eventName: string): Stream<any> {
        let activeListener: Listener<any>;

        return Stream.create({
            start: listener => {
                if (this.disposed) return listener.complete();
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
        if (existing) return existing.events;

        const events: ChannelListeners = new Map();
        const handler = (eventName: string, data: any) => {
            const listeners = events.get(eventName);
            if (!listeners) return;
            const snapshot = (listeners.snapshot ??= [...listeners.active]);
            snapshot.forEach(listener => {
                if (!this.disposed) listener.next(data);
            });
        };
        channel.bind_global(handler);

        this.subscriptions.set(channelName, {events, unbind: () => channel.unbind_global(handler)});
        return events;
    }
}
