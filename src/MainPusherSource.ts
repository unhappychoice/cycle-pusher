import Pusher, {Channel, PresenceChannel} from "pusher-js";
import Stream, {Listener} from "xstream";
import {EventWithMetadata, Member, PayloadInput, PusherSource} from "./interfaces";
import {isolatePusherSink, isolatePusherSource} from "./isolation";
import {
    isMemberEvent,
    MEMBER_ADDED,
    MEMBER_REMOVED,
    SUBSCRIPTION_SUCCEEDED,
    toMember,
    toMembers
} from "./members";

const SUBSCRIPTION_ERROR = "pusher:subscription_error";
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
            cancelledChannels: new WeakMap()
        };
        channelStateByConnection.set(pusher, this.channelState);
        const cleanup = () => this.removeCancelledChannels();
        pusher.connection.bind("connecting", cleanup);
        pusher.connection.bind("disconnected", cleanup);
    }

    public select(channelName: string, eventName: string): Stream<any> {
        this.requireChannelName(channelName);
        const events$ = this.selectEvents(channelName, [eventName]);
        return isMemberEvent(eventName) ? events$.map(toMember) : events$;
    }

    public selectWithMetadata(channelName: string, eventName: string): Stream<EventWithMetadata> {
        this.requireChannelName(channelName);
        if (channelName.startsWith("private-encrypted-")) {
            // Pusher's event-specific callbacks omit falsy decrypted data.
            return this.selectEvents(channelName, [eventName]).map(data => ({data, metadata: {}}));
        }

        return this.listenToChannel(channelName, (receiver, listener) => {
            const {channel, metadataEvents} = receiver;
            return this.addListener(metadataEvents, eventName, listener, emit => {
                const callback = (data: any, metadata?: EventWithMetadata["metadata"]) => {
                    const userId = metadata?.user_id;
                    emit({data, metadata: userId === undefined ? {} : {user_id: userId}});
                };
                channel.bind(eventName, callback);
                return () => channel.unbind(eventName, callback);
            });
        });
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

    public retainChannel(channelName: string): void {
        this.channelState.outboundChannels.add(channelName);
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

    private requireChannelName(channelName: string): void {
        if (channelName in Object.prototype) {
            throw new Error(
                `Invalid channel name "${channelName}": it conflicts with an inherited property.`
            );
        }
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
        return this.listenToChannel(
            channelName,
            (receiver, listener) => {
                const remove = eventNames.map(eventName =>
                    this.addListener(receiver.events, eventName, listener)
                );
                return () => remove.forEach(detach => detach());
            },
            subscribeOnStart,
            eventNames.indexOf(SUBSCRIPTION_ERROR) !== -1
        );
    }

    private listenToChannel<T>(
        channelName: string,
        attach: (receiver: ChannelReceivers, listener: Listener<T>) => () => void,
        subscribeOnStart = true,
        replaySubscriptionError = false
    ): Stream<T> {
        let detach: (() => void) | undefined;
        return Stream.create({
            start: listener => {
                let receiver: ChannelReceivers;
                try {
                    receiver = this.getReceiver(channelName);
                } catch (error) {
                    listener.error(error);
                    return;
                }
                this.bindGlobal(receiver);
                detach = attach(receiver, listener);
                if (replaySubscriptionError && receiver.pendingError) {
                    // Deliver the buffered result once before allowing another attempt.
                    const {data} = receiver.pendingError;
                    receiver.pendingError = undefined;
                    listener.next(data);
                } else if (subscribeOnStart) {
                    this.subscribe(channelName, listener);
                }
            },
            stop: () => {
                detach?.();
                detach = undefined;
                this.releaseChannel(channelName);
            }
        });
    }

    private addListener<T>(
        events: ChannelListeners<T>,
        eventName: string,
        listener: Listener<T>,
        bind?: (emit: (data: T) => void) => () => void
    ): () => void {
        let listeners = events.get(eventName);
        if (!listeners) {
            const entry: EventListeners<T> = {active: new Set()};
            entry.unbind = bind?.(data => this.dispatch(entry, data));
            events.set(eventName, entry);
            listeners = entry;
        }

        const entry = listeners;
        entry.active.add(listener);
        entry.snapshot = undefined;
        return () => {
            entry.active.delete(listener);
            entry.snapshot = undefined;
            if (entry.active.size > 0) return;
            events.delete(eventName);
            entry.unbind?.();
        };
    }

    private dispatch<T>(listeners: EventListeners<T>, data: T): void {
        const snapshot = (listeners.snapshot ??= [...listeners.active]);
        snapshot.forEach(listener => listener.next(data));
    }

    private subscribe(channelName: string, listener: Listener<any>): boolean {
        const receiver = this.channelState.receivers.get(channelName)!;
        const alreadySubscribing = receiver.subscribing;
        receiver.subscribing = true;
        try {
            this.pusher.subscribe(channelName);
            return true;
        } catch (error) {
            // A synchronous authorization throw bypasses Pusher's pending-state reset.
            const channel = this.pusher.channel(channelName);
            if (channel) channel.subscriptionPending = false;
            listener.error(error);
            return false;
        } finally {
            receiver.subscribing = alreadySubscribing;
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

    private getReceiver(channelName: string): ChannelReceivers {
        const {receivers, cancelledChannels} = this.channelState;
        const existing = receivers.get(channelName);
        if (existing) return existing;

        const channel = this.pusher.channels.add(channelName, this.pusher);
        if (channel.subscriptionCancelled) {
            channel.reinstateSubscription();
            cancelledChannels.get(channel)?.();
        }
        const receiver = {channel, events: new Map(), metadataEvents: new Map()};
        receivers.set(channelName, receiver);
        return receiver;
    }

    private bindGlobal(receiver: ChannelReceivers): void {
        if (receiver.unbindGlobal) return;
        const {channel, events} = receiver;
        const callback = (eventName: string, data: any) => {
            const listeners = events.get(eventName);
            if (eventName === SUBSCRIPTION_ERROR && !listeners && receiver.subscribing) {
                receiver.pendingError ??= {data};
                return;
            }
            if (eventName === SUBSCRIPTION_ERROR || eventName === SUBSCRIPTION_SUCCEEDED) {
                receiver.pendingError = undefined;
            }
            if (listeners) this.dispatch(listeners, data);
        };
        channel.bind_global(callback);
        receiver.unbindGlobal = () => channel.unbind_global(callback);
    }

    private releaseChannel(channelName: string): void {
        const {receivers, outboundChannels} = this.channelState;
        const receiver = receivers.get(channelName);
        if (!receiver || receiver.events.size || receiver.metadataEvents.size) return;

        receiver.unbindGlobal?.();
        receivers.delete(channelName);
        if (outboundChannels.has(channelName)) return;

        const {channel} = receiver;
        if (channel.subscriptionPending) this.watchCancelledChannel(channel);
        this.pusher.unsubscribe(channelName);
    }

    private watchCancelledChannel(channel: Channel): void {
        const {cancelledChannels} = this.channelState;
        if (cancelledChannels.has(channel)) return;

        const event = SUBSCRIPTION_ERROR;
        const cleanup = () => {
            channel.unbind(event, onError);
            cancelledChannels.delete(channel);
        };
        const onError = () => {
            if (cancelledChannels.get(channel) !== cleanup) return;
            cleanup();
            if (channel.subscriptionCancelled && this.pusher.channel(channel.name) === channel) {
                this.pusher.unsubscribe(channel.name);
            }
        };
        cancelledChannels.set(channel, cleanup);
        channel.bind(event, onError);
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
                cancelledChannels.get(channel)?.();
                this.pusher.unsubscribe(channel.name);
            }
        });
    }
}

interface ChannelState {
    receivers: Map<string, ChannelReceivers>;
    memberStreams: Map<string, Stream<Member[]>>;
    outboundChannels: Set<string>;
    cancelledChannels: WeakMap<Channel, () => void>;
}

interface ChannelReceivers {
    channel: Channel;
    events: ChannelListeners;
    metadataEvents: ChannelListeners<EventWithMetadata>;
    unbindGlobal?: () => void;
    subscribing?: boolean;
    pendingError?: {data: any};
}

interface EventListeners<T> {
    active: Set<Listener<T>>;
    snapshot?: readonly Listener<T>[];
    unbind?: () => void;
}

type ChannelListeners<T = any> = Map<string, EventListeners<T>>;
