import Pusher, {PresenceChannel} from "pusher-js";
import Stream, {Listener} from "xstream";
import {Member, PayloadInput, PayloadOutput, PusherSource} from "./interfaces";
import {isolatePusherSink, isolatePusherSource} from "./isolation";
import {isMembershipEvent, MEMBER_ADDED, MEMBER_REMOVED, toMembers} from "./members";

const channelStateByConnection = new WeakMap<Pusher, ChannelState>();

export class MainPusherSource implements PusherSource {
    private channelState: ChannelState;
    private pusher: Pusher;

    constructor(pusher: Pusher) {
        this.pusher = pusher;
        const existingState = channelStateByConnection.get(pusher);
        if (existingState) {
            this.channelState = existingState;
            return;
        }

        this.channelState = {
            receivers: new Map(),
            outboundChannels: new Set(),
            cancelledChannels: new WeakSet()
        };
        channelStateByConnection.set(pusher, this.channelState);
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
        if (!channelName.startsWith("presence-")) {
            throw new Error(`Cannot select members of "${channelName}". A presence channel is required.`);
        }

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

    public send({channelName, eventName, data}: PayloadInput): void {
        const {receivers, outboundChannels} = this.channelState;
        const inUse = receivers.has(channelName) || outboundChannels.has(channelName);
        const channel = inUse ? this.pusher.channel(channelName) : this.pusher.subscribe(channelName);
        outboundChannels.add(channelName);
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
        const receivers = this.channelState.receivers.get(channelName);
        if (receivers) {
            receivers.listeners.add(listener);
            return;
        }

        const channel = this.channelState.outboundChannels.has(channelName)
            ? this.pusher.channel(channelName)
            : this.pusher.subscribe(channelName);
        const listeners = new Set([listener]);
        const callback = (eventName: string, data: any) =>
            Array.from(listeners).forEach(output => output.next({channelName, eventName, data}));
        this.channelState.receivers.set(channelName, {
            listeners,
            unbind: () => channel.unbind_global(callback)
        });
        channel.bind_global(callback);
    }

    private removeReceiver(channelName: string, listener: Listener<PayloadOutput>): void {
        const receivers = this.channelState.receivers.get(channelName);
        if (!receivers) return;

        receivers.listeners.delete(listener);
        if (receivers.listeners.size > 0) return;

        this.channelState.receivers.delete(channelName);
        receivers.unbind();
        if (this.channelState.outboundChannels.has(channelName)) return;

        const channel = this.pusher.channel(channelName);
        if (channel?.subscriptionPending) this.watchCancelledChannel(channel);
        this.pusher.unsubscribe(channelName);
    }

    private watchCancelledChannel(channel: ReturnType<Pusher["channel"]>): void {
        const {cancelledChannels} = this.channelState;
        if (cancelledChannels.has(channel)) return;

        const event = "pusher:subscription_error";
        const cleanup = () => {
            channel.unbind(event, cleanup);
            cancelledChannels.delete(channel);
            if (channel.subscriptionCancelled && this.pusher.channel(channel.name) === channel) {
                this.pusher.unsubscribe(channel.name);
            }
        };
        cancelledChannels.add(channel);
        channel.bind(event, cleanup);
    }

    private removeCancelledChannels(): void {
        // Pusher resets pending subscriptions before these connection callbacks run.
        this.pusher.allChannels().forEach(channel => {
            if (this.channelState.cancelledChannels.has(channel) && channel.subscriptionCancelled) {
                this.pusher.unsubscribe(channel.name);
            }
        });
    }
}

interface ChannelState {
    receivers: Map<string, ChannelReceivers>;
    outboundChannels: Set<string>;
    cancelledChannels: WeakSet<ReturnType<Pusher["channel"]>>;
}

interface ChannelReceivers {
    listeners: Set<Listener<PayloadOutput>>;
    unbind: () => void;
}
