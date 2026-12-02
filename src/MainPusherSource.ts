import Pusher, {PresenceChannel} from "pusher-js";
import Stream from "xstream";
import {Member, PayloadInput, PayloadOutput, PusherSource} from "./interfaces";
import {isolatePusherSink, isolatePusherSource} from "./isolation";
import {isMembershipEvent, MEMBER_ADDED, MEMBER_REMOVED, toMembers} from "./members";

export class MainPusherSource implements PusherSource {
    private events: Stream<PayloadOutput>;
    private pusher: Pusher;
    private subscriptions: string[] = [];
    private memberStreams = new Map<string, Stream<Member[]>>();

    constructor(pusher: Pusher) {
        this.events = Stream.create<PayloadOutput>();
        this.pusher = pusher;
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

        const members$ = this.channelMembers(channelName);
        let unsubscribe: () => void;
        return Stream.createWithMemory<Member[]>({
            start: listener => {
                const subscription = members$.subscribe({
                    next: members => {
                        if (this.pusher.channel(channelName).subscribed) {
                            listener.next(members.map(member => ({...member})));
                        }
                    }
                });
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

        const changes$ = this.channelEvents(channelName).filter(event => isMembershipEvent(event.eventName));
        const members$ = Stream.merge(changes$, this.alreadySubscribed(channelName))
            .map(() => toMembers((this.pusher.channel(channelName) as PresenceChannel).members))
            .remember();

        this.memberStreams.set(channelName, members$);
        return members$;
    }

    private channelEvents(channelName: string): Stream<PayloadOutput> {
        this.bindChannel(channelName);

        return this.events.filter(event => event.channelName == channelName);
    }

    private alreadySubscribed(channelName: string): Stream<any> {
        return Stream.of(null).filter(() => this.pusher.channel(channelName).subscribed);
    }

    private bindChannel(channelName: string) {
        if (this.subscriptions.indexOf(channelName) !== -1) return;
        const channel = this.pusher.subscribe(channelName);

        channel.bind_global((eventName: string, data: any) => {
            this.events.shamefullySendNext({channelName, eventName, data});
        });

        this.subscriptions.push(channelName);
    }
}
