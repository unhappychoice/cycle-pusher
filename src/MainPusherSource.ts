import Pusher, {PresenceChannel} from "pusher-js";
import Stream, {Listener} from "xstream";
import {Member, PayloadInput, PusherSource, SendFailure} from "./interfaces";
import {isolatePusherSink, isolatePusherSource} from "./isolation";
import {
    isMemberEvent,
    MEMBER_ADDED,
    MEMBER_REMOVED,
    SUBSCRIPTION_SUCCEEDED,
    toMember,
    toMembers
} from "./members";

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
            memberStreams: new Map(),
            outboundChannels: new Set(),
            cancelledChannels: new WeakSet()
        };
        channelStateByConnection.set(pusher, this.channelState);
        const cleanup = () => this.removeCancelledChannels();
        pusher.connection.bind("connecting", cleanup);
        pusher.connection.bind("disconnected", cleanup);
    }

    public select(channelName: string, eventName: string): Stream<any> {
        if (channelName in Object.prototype) {
            throw new Error(
                `Invalid channel name "${channelName}": it conflicts with an inherited property.`
            );
        }

        const events$ = this.selectEvents(channelName, [eventName]);
        return isMemberEvent(eventName) ? events$.map(toMember) : events$;
    }

    public selectMembers(channelName: string): Stream<Member[]> {
        this.requirePresenceChannel(channelName);

        const members$ = this.channelMembers(channelName);
        let rosterListener: Listener<Member[]>;
        return Stream.createWithMemory<Member[]>({
            start: listener => {
                let emitted = false;
                rosterListener = {
                    next: members => {
                        emitted = true;
                        listener.next(members.map(toMember));
                    },
                    error: error => {
                        emitted = true;
                        listener.error(error);
                    },
                    complete: () => listener.complete()
                };
                members$.addListener(rosterListener);
                if (emitted) return;
                if (this.subscribe(channelName, listener) && !emitted) {
                    this.emitInitialMembers(channelName, listener);
                }
            },
            stop: () => members$.removeListener(rosterListener)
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

    public send(payload: PayloadInput): SendFailure | undefined {
        const {eventName} = payload;
        if (typeof eventName !== "string" || !eventName.startsWith("client-")) {
            return {payload, reason: "invalid-event-name"};
        }

        const channel = this.pusher.channel(payload.channelName);
        if (typeof channel?.trigger !== "function" || channel.subscriptionCancelled) {
            return {payload, reason: "channel-not-found"};
        }

        this.channelState.outboundChannels.add(payload.channelName);
        try {
            return channel.trigger(eventName, payload.data) === false
                ? {payload, reason: "trigger-rejected"}
                : undefined;
        } catch (error) {
            return {payload, reason: "trigger-error", error};
        }
    }

    private channelMembers(channelName: string): Stream<Member[]> {
        const {memberStreams} = this.channelState;
        const existing$ = memberStreams.get(channelName);
        if (existing$) return existing$;

        const members$ = this.selectEvents(
            channelName,
            [SUBSCRIPTION_SUCCEEDED, MEMBER_ADDED, MEMBER_REMOVED],
            false
        ).map(() => this.readMembers(channelName));
        memberStreams.set(channelName, members$);
        return members$;
    }

    private requirePresenceChannel(channelName: string): void {
        if (!channelName.startsWith("presence-")) {
            throw new Error(`Cannot select members of "${channelName}". A presence channel is required.`);
        }
    }

    private selectEvents(
        channelName: string,
        eventNames: readonly string[],
        subscribeOnStart = true
    ): Stream<any> {
        let activeListener: Listener<any>;
        return Stream.create({
            start: listener => {
                activeListener = listener;
                let events: ChannelListeners;
                try {
                    events = this.bindChannel(channelName).events;
                } catch (error) {
                    listener.error(error);
                    return;
                }
                eventNames.forEach(eventName => {
                    const listeners = events.get(eventName) ?? [];
                    events.set(eventName, [...listeners, listener]);
                });
                if (subscribeOnStart) this.subscribe(channelName, listener);
            },
            stop: () =>
                eventNames.forEach(eventName => this.removeReceiver(channelName, eventName, activeListener))
        });
    }

    private subscribe(channelName: string, listener: Listener<any>): boolean {
        try {
            this.pusher.subscribe(channelName);
            return true;
        } catch (error) {
            // A synchronous authorization throw bypasses Pusher's pending-state reset.
            const channel = this.pusher.channel(channelName);
            if (channel) channel.subscriptionPending = false;
            listener.error(error);
            return false;
        }
    }

    private emitInitialMembers(channelName: string, listener: Listener<Member[]>): void {
        let members: Member[];
        try {
            if (!this.pusher.channel(channelName)?.subscribed) return;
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

    private bindChannel(channelName: string): ChannelReceivers {
        const {receivers} = this.channelState;
        const existing = receivers.get(channelName);
        if (existing) return existing;

        const channel = this.pusher.channels.add(channelName, this.pusher);
        if (channel.subscriptionCancelled) channel.reinstateSubscription();

        const events: ChannelListeners = new Map();
        const callback = (eventName: string, data: any) => {
            const listeners = events.get(eventName);
            if (listeners) listeners.forEach(listener => listener.next(data));
        };
        const receiver = {events, unbind: () => channel.unbind_global(callback)};
        channel.bind_global(callback);
        receivers.set(channelName, receiver);
        return receiver;
    }

    private removeReceiver(channelName: string, eventName: string, listener: Listener<any>): void {
        const {receivers, outboundChannels} = this.channelState;
        const receiver = receivers.get(channelName);
        const listeners = receiver?.events.get(eventName);
        if (!receiver || !listeners) return;

        const remaining = listeners.filter(active => active !== listener);
        if (remaining.length === 0) receiver.events.delete(eventName);
        else receiver.events.set(eventName, remaining);
        if (receiver.events.size > 0) return;

        receivers.delete(channelName);
        receiver.unbind();
        if (outboundChannels.has(channelName)) return;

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
        const {cancelledChannels, receivers} = this.channelState;
        this.pusher.allChannels().forEach(channel => {
            if (
                cancelledChannels.has(channel) &&
                channel.subscriptionCancelled &&
                !receivers.has(channel.name)
            ) {
                this.pusher.unsubscribe(channel.name);
            }
        });
    }
}

interface ChannelState {
    receivers: Map<string, ChannelReceivers>;
    memberStreams: Map<string, Stream<Member[]>>;
    outboundChannels: Set<string>;
    cancelledChannels: WeakSet<ReturnType<Pusher["channel"]>>;
}

interface ChannelReceivers {
    events: ChannelListeners;
    unbind: () => void;
}

type ChannelListeners = Map<string, readonly Listener<any>[]>;
