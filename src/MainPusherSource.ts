import Pusher, {PresenceChannel} from "pusher-js";
import Stream from "xstream";
import {Member, PayloadInput, PayloadOutput, PusherSource} from "./interfaces";
import {isolatePusherSink, isolatePusherSource} from "./isolation";
import {isMembershipEvent, MEMBER_ADDED, MEMBER_REMOVED, SUBSCRIPTION_SUCCEEDED, toMembers} from "./members";

const SUBSCRIPTION_ERROR = "pusher:subscription_error";

export class MainPusherSource implements PusherSource {
    private events: Stream<PayloadOutput>;
    private pusher: Pusher;
    private subscriptions: string[] = [];
    private pendingErrors = new Map<string, PayloadOutput>();

    constructor(pusher: Pusher) {
        this.events = Stream.create<PayloadOutput>();
        this.pusher = pusher;
    }

    public select(channelName: string, eventName: string): Stream<any> {
        const events$ = this.channelEvents(channelName).filter(event => event.eventName == eventName);
        const selected$ =
            eventName === SUBSCRIPTION_ERROR
                ? Stream.merge(events$, this.pendingError(channelName))
                : events$;
        return selected$.map(event => event.data);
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

    private channelEvents(channelName: string): Stream<PayloadOutput> {
        this.bindChannel(channelName);

        return this.events.filter(event => event.channelName == channelName);
    }

    private alreadySubscribed(channelName: string): Stream<any> {
        return Stream.of(null).filter(() => this.pusher.channel(channelName).subscribed);
    }

    private pendingError(channelName: string): Stream<PayloadOutput> {
        return Stream.of(null)
            .map(() => {
                const error = this.pendingErrors.get(channelName);
                this.pendingErrors.delete(channelName);
                return error;
            })
            .filter(error => error !== undefined);
    }

    private bindChannel(channelName: string) {
        if (this.subscriptions.indexOf(channelName) !== -1) return;
        const channel = this.pusher.channels.add(channelName, this.pusher);
        let subscribing = true;

        channel.bind_global((eventName: string, data: any) => {
            const event = {channelName, eventName, data};
            if (eventName === SUBSCRIPTION_ERROR && subscribing) {
                this.pendingErrors.set(channelName, event);
                return;
            }
            if (eventName === SUBSCRIPTION_ERROR || eventName === SUBSCRIPTION_SUCCEEDED) {
                this.pendingErrors.delete(channelName);
            }
            this.events.shamefullySendNext(event);
        });

        this.subscriptions.push(channelName);
        try {
            this.pusher.subscribe(channelName);
        } finally {
            subscribing = false;
        }
    }
}
