import Pusher, {PresenceChannel} from "pusher-js";
import Stream from "xstream";
import {Member, PayloadInput, PayloadOutput, PusherSource} from "./interfaces";
import {isolatePusherSink, isolatePusherSource} from "./isolation";
import {isMembershipEvent, MEMBER_ADDED, MEMBER_REMOVED, toMembers} from "./members";

export class MainPusherSource implements PusherSource {
    private events: Stream<PayloadOutput>;
    private pusher: Pusher;
    private subscriptions: string[] = [];
    private channelResets$: Stream<void>;

    constructor(pusher: Pusher) {
        this.events = Stream.create<PayloadOutput>();
        this.pusher = pusher;
        this.channelResets$ = this.observeChannelResets();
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

    private channelEvents(channelName: string): Stream<PayloadOutput> {
        this.bindChannel(channelName);

        return this.events.filter(event => event.channelName == channelName);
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

    private bindChannel(channelName: string) {
        if (this.subscriptions.indexOf(channelName) !== -1) return;
        const channel = this.pusher.subscribe(channelName);

        channel.bind_global((eventName: string, data: any) => {
            this.events.shamefullySendNext({channelName, eventName, data});
        });

        this.subscriptions.push(channelName);
    }
}
