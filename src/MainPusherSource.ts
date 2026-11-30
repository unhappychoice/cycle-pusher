import Pusher, {PresenceChannel} from "pusher-js";
import Stream, {Listener} from "xstream";
import {Member, PayloadInput, PayloadOutput, PusherSource} from "./interfaces";
import {isolatePusherSink, isolatePusherSource} from "./isolation";
import {isMembershipEvent, MEMBER_ADDED, MEMBER_REMOVED, toMembers} from "./members";

export class MainPusherSource implements PusherSource {
    private receivers = new Map<string, ChannelReceivers>();
    private outboundChannels = new Set<string>();
    private cancelledChannels = new WeakSet<ReturnType<Pusher["channel"]>>();
    private pusher: Pusher;

    constructor(pusher: Pusher) {
        this.pusher = pusher;
        const cleanup = () => this.removeCancelledChannels();
        pusher.connection.bind("connecting", cleanup);
        pusher.connection.bind("disconnected", cleanup);
    }

    public select(channelName: string, eventName: string): Stream<any> {
        return this.channelEvents(channelName)
            .filter(event => event.eventName == eventName)
            .map(event => event.data);
    }

    public selectMembers(channelName: string): Stream<Member[]> {
        const changes$ = this.channelEvents(channelName).filter(event => isMembershipEvent(event.eventName));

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

    public send({ channelName, eventName, data }: PayloadInput): void {
        const inUse = this.receivers.has(channelName) || this.outboundChannels.has(channelName);
        const channel = inUse ? this.pusher.channel(channelName) : this.pusher.subscribe(channelName);
        this.outboundChannels.add(channelName);
        channel.trigger(eventName, data);
    }

    private channelEvents(channelName: string): Stream<PayloadOutput> {
        let listener: Listener<PayloadOutput>;
        return Stream.create<PayloadOutput>({
            start: output => {
                listener = output;
                this.addReceiver(channelName, output);
            },
            stop: () => this.removeReceiver(channelName, listener)
        });
    }

    private alreadySubscribed(channelName: string): Stream<any> {
        return Stream.of(null).filter(() => this.pusher.channel(channelName).subscribed);
    }

    private addReceiver(channelName: string, listener: Listener<PayloadOutput>): void {
        const receivers = this.receivers.get(channelName);
        if (receivers) {
            receivers.listeners.add(listener);
            return;
        }

        const channel = this.outboundChannels.has(channelName)
            ? this.pusher.channel(channelName)
            : this.pusher.subscribe(channelName);
        const listeners = new Set([listener]);
        const callback = (eventName: string, data: any) =>
            Array.from(listeners).forEach(output => output.next({ channelName, eventName, data }));
        this.receivers.set(channelName, { listeners, unbind: () => channel.unbind_global(callback) });
        channel.bind_global(callback);
    }

    private removeReceiver(channelName: string, listener: Listener<PayloadOutput>): void {
        const receivers = this.receivers.get(channelName);
        if (!receivers) return;

        receivers.listeners.delete(listener);
        if (receivers.listeners.size > 0) return;

        this.receivers.delete(channelName);
        receivers.unbind();
        if (this.outboundChannels.has(channelName)) return;

        const channel = this.pusher.channel(channelName);
        if (channel?.subscriptionPending) this.watchCancelledChannel(channel);
        this.pusher.unsubscribe(channelName);
    }

    private watchCancelledChannel(channel: ReturnType<Pusher["channel"]>): void {
        if (this.cancelledChannels.has(channel)) return;

        const event = "pusher:subscription_error";
        const cleanup = () => {
            channel.unbind(event, cleanup);
            this.cancelledChannels.delete(channel);
            if (channel.subscriptionCancelled && this.pusher.channel(channel.name) === channel) {
                this.pusher.unsubscribe(channel.name);
            }
        };
        this.cancelledChannels.add(channel);
        channel.bind(event, cleanup);
    }

    private removeCancelledChannels(): void {
        // Pusher resets pending subscriptions before these connection callbacks run.
        this.pusher.allChannels().forEach(channel => {
            if (this.cancelledChannels.has(channel) && channel.subscriptionCancelled) {
                this.pusher.unsubscribe(channel.name);
            }
        });
    }
}

interface ChannelReceivers {
    listeners: Set<Listener<PayloadOutput>>;
    unbind: () => void;
}
