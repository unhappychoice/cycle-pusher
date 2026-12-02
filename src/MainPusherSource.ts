import Pusher, {PresenceChannel} from "pusher-js";
import Stream, {Subscription} from "xstream";
import {Member, PayloadInput, PayloadOutput, PusherSource} from "./interfaces";
import {isolatePusherSink, isolatePusherSource} from "./isolation";
import {isMembershipEvent, MEMBER_ADDED, MEMBER_REMOVED, toMembers} from "./members";

export class MainPusherSource implements PusherSource {
    private events: Stream<PayloadOutput>;
    private pusher: Pusher;
    private channelCleanups = new Map<string, () => void>();
    private disposed = false;

    constructor(
        pusher: Pusher,
        private sinkSubscription: Subscription
    ) {
        this.events = Stream.create<PayloadOutput>();
        this.pusher = pusher;
    }

    public dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.sinkSubscription.unsubscribe();
        this.channelCleanups.forEach(unbind => unbind());
        this.channelCleanups.clear();
        this.unregisterClient();
        this.pusher.disconnect();
        this.events.shamefullySendComplete();
    }

    public select(channelName: string, eventName: string): Stream<any> {
        return this.channelEvents(channelName)
            .filter(event => event.eventName == eventName)
            .map(event => event.data);
    }

    public selectMembers(channelName: string): Stream<Member[]> {
        if (!channelName.startsWith("presence-")) {
            throw new Error(`Cannot select members of "${channelName}". A presence channel is required.`);
        }

        const changes$ = this.channelEvents(channelName).filter(event => isMembershipEvent(event.eventName));

        return Stream.merge(this.alreadySubscribed(channelName), changes$)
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
        // Before readiness, remove immediately so ready() cannot connect this client.
        if (!Pusher.isReady) return remove();

        // ready() sets isReady before iterating over the registry.
        void Promise.resolve().then(() => {
            remove();
            // ready() may have connected this client after dispose() disconnected it.
            if (this.pusher.connection.state !== "disconnected") this.pusher.disconnect();
        });
    }

    private channelEvents(channelName: string): Stream<PayloadOutput> {
        if (this.disposed) return Stream.empty();
        this.bindChannel(channelName);

        return this.events.filter(event => event.channelName == channelName);
    }

    private alreadySubscribed(channelName: string): Stream<any> {
        return Stream.of(null).filter(() => !this.disposed && this.pusher.channel(channelName).subscribed);
    }

    private bindChannel(channelName: string) {
        if (this.channelCleanups.has(channelName)) return;
        const channel = this.pusher.subscribe(channelName);
        const handler = (eventName: string, data: any) => {
            if (!this.disposed) this.events.shamefullySendNext({channelName, eventName, data});
        };
        channel.bind_global(handler);
        this.channelCleanups.set(channelName, () => channel.unbind_global(handler));
    }
}
