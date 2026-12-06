import Pusher, {Channel, PresenceChannel} from "pusher-js";
import Stream, {Listener, MemoryStream} from "xstream";
import {ConnectionState, EventWithMetadata, Member, PayloadInput, PusherSource} from "./interfaces";
import {isolatePusherSink, isolatePusherSource} from "./isolation";
import {
    isMemberEvent,
    MEMBER_ADDED,
    MEMBER_REMOVED,
    SUBSCRIPTION_SUCCEEDED,
    readMemberEntries,
    toMember
} from "./members";

import {SUBSCRIPTION_ERROR, SubscriptionAcknowledgements} from "./subscriptionAcknowledgements";

export class MainPusherSource implements PusherSource {
    private connectionState$: MemoryStream<ConnectionState>;
    private channelState: ChannelState = {
        receivers: new Map(),
        memberStreams: new Map(),
        outboundChannels: new Set(),
        cancelledChannels: new WeakMap()
    };
    private channelResets$: Stream<void>;
    private disposed = false;
    private acknowledgements = new SubscriptionAcknowledgements(channel => this.recoverSubscription(channel));
    private resetSubscriptions = () => {
        this.acknowledgements.reset();
        this.removeCancelledChannels();
    };

    constructor(
        private pusher: Pusher,
        private disposeDriver?: () => void,
        private releaseNetworkCallbacks?: () => void
    ) {
        this.connectionState$ = this.observeConnection();
        pusher.connection.bind("connecting", this.resetSubscriptions);
        pusher.connection.bind("disconnected", this.resetSubscriptions);
        this.channelResets$ = this.observeChannelResets();
    }

    public connectionState(): MemoryStream<ConnectionState> {
        return this.connectionState$;
    }

    public dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.acknowledgements.reset();
        this.disposeDriver?.();
        const {receivers, memberStreams, outboundChannels, cancelledChannels} = this.channelState;
        const listeners = new Set<Listener<any>>();
        receivers.forEach(receiver => {
            receiver.unbindGlobal?.();
            this.collectListeners(receiver.events, listeners);
            this.collectListeners(receiver.metadataEvents, listeners);
        });
        receivers.clear();
        memberStreams.clear();
        outboundChannels.clear();
        this.pusher.allChannels().forEach(channel => cancelledChannels.get(channel)?.());
        const {connection} = this.pusher;
        connection.unbind("connecting", this.resetSubscriptions);
        connection.unbind("disconnected", this.resetSubscriptions);
        this.channelResets$.shamefullySendComplete();
        // Cancel xstream's deferred stop if the last listener just unsubscribed.
        this.connectionState$.addListener({});
        this.connectionState$.shamefullySendComplete();
        this.releaseNetworkCallbacks?.();
        this.unregisterClient();
        this.pusher.disconnect();
        listeners.forEach(listener => listener.complete());
    }

    public selectChannelResets(): Stream<void> {
        return this.channelResets$;
    }

    public select(channelName: string, eventName: string): Stream<any> {
        if (this.disposed) return Stream.empty();
        this.requireChannelName(channelName);
        const events$ = this.selectEvents(channelName, [eventName]);
        return isMemberEvent(eventName) ? events$.map(toMember) : events$;
    }

    public selectWithMetadata(channelName: string, eventName: string): Stream<EventWithMetadata> {
        if (this.disposed) return Stream.empty();
        this.requireChannelName(channelName);
        if (channelName.startsWith("private-encrypted-")) {
            // Pusher's event-specific callbacks omit falsy decrypted data.
            return this.selectEvents(channelName, [eventName]).map(data => ({data, metadata: {}}));
        }

        return this.listenToChannel(
            channelName,
            (receiver, listener) => {
                const {channel, metadataEvents} = receiver;
                return this.addListener(metadataEvents, eventName, listener, emit => {
                    const callback = (data: any, metadata?: EventWithMetadata["metadata"]) => {
                        const userId = metadata?.user_id;
                        emit({
                            data: isMemberEvent(eventName) ? toMember(data) : data,
                            metadata: userId === undefined ? {} : {user_id: userId}
                        });
                    };
                    channel.bind(eventName, callback);
                    return () => channel.unbind(eventName, callback);
                });
            },
            true,
            eventName === SUBSCRIPTION_ERROR ? data => ({data, metadata: {}}) : undefined
        );
    }

    public selectMembers(channelName: string): Stream<Member[]> {
        this.requirePresenceChannel(channelName);

        if (this.disposed) return Stream.empty();
        let detach: (() => void) | undefined;
        return Stream.createWithMemory<Member[]>({
            start: listener => {
                if (this.disposed) return listener.complete();
                const roster = this.channelMembers(channelName);
                let emitted = false;
                let lastEntries: Member[] | undefined;
                const rosterListener: Listener<Member[]> = {
                    next: members => {
                        if (lastEntries === members) return;
                        lastEntries = members;
                        emitted = true;
                        this.emitMemberSnapshot(members, listener);
                    },
                    error: error => {
                        emitted = true;
                        listener.error(error);
                    },
                    complete: () => listener.complete()
                };
                roster.listeners++;
                detach = () => {
                    if (--roster.listeners === 0) this.channelState.memberStreams.delete(channelName);
                    roster.stream.removeListener(rosterListener);
                };
                roster.stream.addListener(rosterListener);
                if (emitted || this.disposed) return;
                if (this.subscribe(channelName, listener) && !emitted) {
                    this.emitInitialMembers(channelName, roster, rosterListener);
                }
            },
            stop: () => {
                const remove = detach;
                detach = undefined;
                remove?.();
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

    public retainChannel(channelName: string): void {
        this.channelState.outboundChannels.add(channelName);
    }

    public releaseOutboundChannel(channelName: string): void {
        if (this.channelState.outboundChannels.delete(channelName)) {
            this.unsubscribeIfUnused(channelName);
        }
    }

    private recoverSubscription(channel: Channel): void {
        // An acknowledgement identifies the channel only, so retries need a new socket.
        this.pusher.disconnect();
        try {
            channel.emit(SUBSCRIPTION_ERROR, {
                type: "SubscriptionError",
                error: "Channel subscription acknowledgement timed out"
            });
        } finally {
            if (!this.disposed) this.pusher.connect();
        }
    }

    private observeConnection(): MemoryStream<ConnectionState> {
        const connection = this.pusher.connection;
        let onStateChange: ((change: {current: ConnectionState}) => void) | undefined;

        return Stream.createWithMemory<ConnectionState>({
            start: listener => {
                if (this.disposed) return listener.complete();
                onStateChange = ({current}) => listener.next(current);
                connection.bind("state_change", onStateChange);
                listener.next(connection.state as ConnectionState);
            },
            stop: () => {
                if (onStateChange) connection.unbind("state_change", onStateChange);
                onStateChange = undefined;
            }
        });
    }

    private collectListeners<T>(events: ChannelListeners<T>, listeners: Set<Listener<any>>): void {
        events.forEach(group => {
            group.active.forEach(listener => listeners.add(listener));
            group.active.clear();
            group.unbind?.();
        });
        events.clear();
    }

    private observeChannelResets(): Stream<void> {
        const resetEvents = ["connecting", "disconnected"];
        let reset: (() => void) | undefined;

        return Stream.create<void>({
            start: listener => {
                if (this.disposed) return listener.complete();
                const callback = () => listener.next(undefined);
                reset = callback;
                resetEvents.forEach(event => this.pusher.connection.bind(event, callback));
            },
            stop: () => {
                const callback = reset;
                reset = undefined;
                if (callback) resetEvents.forEach(event => this.pusher.connection.unbind(event, callback));
            }
        });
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

    private channelMembers(channelName: string): MemberStream {
        const {memberStreams} = this.channelState;
        const existing = memberStreams.get(channelName);
        if (existing) return existing;

        const changes$ = this.selectEvents(
            channelName,
            [SUBSCRIPTION_SUCCEEDED, MEMBER_ADDED, MEMBER_REMOVED],
            false
        )
            .map(() => this.pusher.channel(channelName) as PresenceChannel)
            .filter(channel => channel.subscribed)
            .map(channel => (roster.entries ??= readMemberEntries(channel.members)));

        const roster: MemberStream = {
            stream: Stream.merge(
                this.channelResets$.map((): Member[] => {
                    roster.entries = undefined;
                    return [];
                }),
                changes$
            ),
            listeners: 0
        };
        memberStreams.set(channelName, roster);
        return roster;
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
            eventNames.indexOf(SUBSCRIPTION_ERROR) !== -1 ? data => data : undefined
        );
    }

    private listenToChannel<T>(
        channelName: string,
        attach: (receiver: ChannelReceivers, listener: Listener<T>) => () => void,
        subscribeOnStart = true,
        mapSubscriptionError?: (data: any) => T
    ): Stream<T> {
        let detach: (() => void) | undefined;
        return Stream.create({
            start: listener => {
                if (this.disposed) return listener.complete();
                let receiver: ChannelReceivers;
                try {
                    receiver = this.getReceiver(channelName);
                } catch (error) {
                    listener.error(error);
                    return;
                }
                this.bindGlobal(channelName, receiver);
                detach = attach(receiver, listener);
                if (mapSubscriptionError && receiver.pendingError) {
                    // Deliver the buffered result once before allowing another attempt.
                    const {data} = receiver.pendingError;
                    receiver.pendingError = undefined;
                    listener.next(mapSubscriptionError(data));
                } else if (subscribeOnStart) {
                    this.subscribe(channelName, listener);
                }
            },
            stop: () => {
                detach?.();
                detach = undefined;
                this.releaseReceiveChannel(channelName);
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
            if (!entry.active.delete(listener)) return;
            entry.snapshot = undefined;
            if (entry.active.size > 0) return;
            events.delete(eventName);
            entry.unbind?.();
        };
    }

    private dispatch<T>(listeners: EventListeners<T>, data: T): void {
        const snapshot = (listeners.snapshot ??= [...listeners.active]);
        snapshot.forEach(listener => {
            if (!this.disposed) listener.next(data);
        });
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

    private emitInitialMembers(
        channelName: string,
        roster: MemberStream,
        listener: Listener<Member[]>
    ): void {
        let members: Member[];
        try {
            const channel = this.pusher.channel(channelName) as PresenceChannel | undefined;
            if (!channel?.subscribed) return;
            members = roster.entries ??= readMemberEntries(channel.members);
        } catch (error) {
            listener.error(error);
            return;
        }
        listener.next(members);
    }

    private emitMemberSnapshot(members: Member[], listener: Listener<Member[]>): void {
        let snapshot: Member[];
        try {
            snapshot = members.map(toMember);
        } catch (error) {
            listener.error(error);
            return;
        }
        listener.next(snapshot);
    }

    private getReceiver(channelName: string): ChannelReceivers {
        const {receivers, cancelledChannels} = this.channelState;
        const existing = receivers.get(channelName);
        if (existing) return existing;

        const channel = this.pusher.channels.add(channelName, this.pusher);
        this.acknowledgements.watch(channel);
        if (channel.subscriptionCancelled) {
            channel.reinstateSubscription();
            cancelledChannels.get(channel)?.();
        }
        const receiver = {channel, events: new Map(), metadataEvents: new Map()};
        receivers.set(channelName, receiver);
        return receiver;
    }

    private bindGlobal(channelName: string, receiver: ChannelReceivers): void {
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
            if (eventName === SUBSCRIPTION_SUCCEEDED || isMemberEvent(eventName)) {
                const roster = this.channelState.memberStreams.get(channelName);
                if (roster) roster.entries = undefined;
            }
            if (listeners) this.dispatch(listeners, data);
        };
        channel.bind_global(callback);
        receiver.unbindGlobal = () => channel.unbind_global(callback);
    }

    private releaseReceiveChannel(channelName: string): void {
        const {receivers} = this.channelState;
        const receiver = receivers.get(channelName);
        if (!receiver || receiver.events.size || receiver.metadataEvents.size) return;

        receiver.unbindGlobal?.();
        receivers.delete(channelName);
        this.unsubscribeIfUnused(channelName, receiver.channel);
    }

    private unsubscribeIfUnused(channelName: string, receiverChannel?: Channel): void {
        const {receivers, outboundChannels} = this.channelState;
        if (receivers.has(channelName) || outboundChannels.has(channelName)) return;

        const channel = receiverChannel ?? this.pusher.channel(channelName);
        if (channel?.subscriptionPending) this.watchCancelledChannel(channel);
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
    memberStreams: Map<string, MemberStream>;
    outboundChannels: Set<string>;
    cancelledChannels: WeakMap<Channel, () => void>;
}

interface MemberStream {
    stream: Stream<Member[]>;
    listeners: number;
    entries?: Member[];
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
