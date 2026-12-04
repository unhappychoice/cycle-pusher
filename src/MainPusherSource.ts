import Pusher, {Channel, PresenceChannel} from "pusher-js";
import Stream, {Listener} from "xstream";
import {Member, PayloadInput, PusherSource, SendError, SendFailure} from "./interfaces";
import {isolatePusherSink, isolatePusherSource} from "./isolation";
import {
    isMemberEvent,
    MEMBER_ADDED,
    MEMBER_REMOVED,
    SUBSCRIPTION_SUCCEEDED,
    toMember,
    toMembers
} from "./members";

declare function setTimeout(callback: () => void, delay: number): unknown;
declare const console: {error(message: string, error: unknown): void};

const UNAVAILABLE_STATES = ["unavailable", "failed", "disconnected"];
interface EventListeners {
    active: Set<Listener<any>>;
    snapshot?: readonly Listener<any>[];
}

type ChannelListeners = Map<string, EventListeners>;

export class MainPusherSource implements PusherSource {
    private pusher: Pusher;
    private failedSubscriptions = new Set<string>();
    private pending = new Map<string, PayloadInput[]>();
    private draining = new Set<string>();
    private sendErrors = new Map<string, Stream<SendError>>();
    private reportingSendError = false;
    private subscriptions = new Map<string, ChannelListeners>();
    private memberStreams = new Map<string, Stream<Member[]>>();

    constructor(
        pusher: Pusher,
        private readonly onSendFailure?: (failure: SendFailure) => void
    ) {
        this.pusher = pusher;
        ["connecting", "disconnected"].forEach(state => {
            pusher.connection.bind(state, () => this.failedSubscriptions.clear());
        });
        UNAVAILABLE_STATES.forEach(state => {
            pusher.connection.bind(state, () => this.failPending(state));
        });
    }

    public select(channelName: string, eventName: string): Stream<any> {
        const events$ = this.selectEvent(this.bindChannel(channelName), eventName);
        return isMemberEvent(eventName) ? events$.map(toMember) : events$;
    }

    public selectSendErrors(channelName: string): Stream<SendError> {
        const existing = this.sendErrors.get(channelName);
        if (existing) return existing;

        const errors = Stream.createWithMemory<SendError>();
        this.sendErrors.set(channelName, errors);
        return errors;
    }

    public send(payload: PayloadInput): void {
        const channel = this.pusher.channel(payload.channelName);
        const queued = this.pending.get(payload.channelName);
        if (!channel || typeof channel.trigger !== "function") {
            this.report({payload, reason: "channel-not-registered"});
        } else if (this.connectionUnavailable()) {
            this.report({payload, reason: "connection-unavailable", cause: this.pusher.connection.state});
        } else if (
            this.pusher.connection.state === "connected" &&
            !channel.subscribed &&
            !channel.subscriptionPending &&
            this.failedSubscriptions.has(payload.channelName)
        ) {
            this.report({payload, reason: "subscription-error"});
        } else {
            const snapshot = {...payload};
            if (queued) queued.push(snapshot);
            else this.pending.set(payload.channelName, [snapshot]);
            this.drain(channel, payload.channelName);
        }
    }

    public selectMembers(channelName: string): Stream<Member[]> {
        this.requirePresenceChannel(channelName);

        const events = this.bindChannel(channelName);
        const members$ = this.channelMembers(channelName, events);
        let rosterListener: Listener<Member[]>;
        return Stream.createWithMemory<Member[]>({
            start: listener => {
                rosterListener = {
                    next: members => listener.next(members.map(toMember)),
                    error: error => listener.error(error),
                    complete: () => listener.complete()
                };
                members$.addListener(rosterListener);
                this.emitInitialMembers(channelName, listener);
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

    private trigger(channel: Channel, payload: PayloadInput): void {
        let accepted: boolean;
        try {
            accepted = channel.trigger(payload.eventName, payload.data);
        } catch (cause) {
            this.report({payload, reason: "trigger-error", cause});
            return;
        }
        if (accepted === false) this.report({payload, reason: "trigger-rejected"});
    }

    private report(error: SendError): void {
        if (this.reportingSendError) {
            setTimeout(() => this.report(error), 0);
            return;
        }

        this.reportingSendError = true;
        try {
            this.emitSendError(error);
            this.reportSendFailure(error);
        } finally {
            this.reportingSendError = false;
        }
    }

    private emitSendError(error: SendError): void {
        try {
            this.selectSendErrors(error.payload.channelName).shamefullySendNext(error);
        } catch (cause) {
            console.error("Pusher send error listener threw", cause);
        }
    }

    private connectionUnavailable(): boolean {
        return UNAVAILABLE_STATES.indexOf(this.pusher.connection.state) !== -1;
    }

    private failPending(state: string): void {
        const pending = this.pending;
        this.pending = new Map();
        pending.forEach(queue =>
            queue.forEach(payload => this.report({payload, reason: "connection-unavailable", cause: state}))
        );
    }

    private drain(channel: Channel, channelName: string): void {
        const queued = this.pending.get(channelName);
        if (!queued || this.draining.has(channelName) || !this.canSend(channel)) return;

        this.draining.add(channelName);
        try {
            const batchSize = queued.length;
            for (let sent = 0; sent < batchSize && this.pending.get(channelName) === queued; sent++) {
                if (!this.canSend(channel)) break;
                this.trigger(channel, queued.shift()!);
            }
        } finally {
            if (this.pending.get(channelName) === queued && !queued.length) this.pending.delete(channelName);
            this.continueDrain(channel, channelName);
        }
    }

    private canSend(channel: Channel): boolean {
        return this.pusher.connection.state === "connected" && channel.subscribed;
    }

    private continueDrain(channel: Channel, channelName: string): void {
        if (!this.pending.has(channelName)) {
            this.draining.delete(channelName);
            return;
        }

        setTimeout(() => {
            this.draining.delete(channelName);
            this.drain(channel, channelName);
        }, 0);
    }

    private failSubscription(channelName: string, cause: unknown): void {
        this.failedSubscriptions.add(channelName);
        const queued = this.pending.get(channelName) || [];
        this.pending.delete(channelName);
        queued.forEach(payload => this.report({payload, reason: "subscription-error", cause}));
    }

    private reportSendFailure({payload, reason, cause}: SendError): void {
        switch (reason) {
            case "channel-not-registered":
                this.onSendFailure?.({payload, reason: "channel-not-found"});
                break;
            case "trigger-rejected":
                this.onSendFailure?.({payload, reason});
                break;
            case "trigger-error":
                this.onSendFailure?.({payload, reason, error: cause});
                break;
        }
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
            start(listener) {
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
        // A synchronous authorization failure can occur before the first listener is bound.
        if (
            this.pusher.connection.state === "connected" &&
            !channel.subscribed &&
            !channel.subscriptionPending
        ) {
            this.failedSubscriptions.add(channelName);
        }

        const existing = this.subscriptions.get(channelName);
        if (existing) return existing;

        const events: ChannelListeners = new Map();
        channel.bind_global((eventName: string, data: any) => {
            if (eventName === SUBSCRIPTION_SUCCEEDED) {
                this.failedSubscriptions.delete(channelName);
                this.drain(channel, channelName);
            } else if (eventName === "pusher:subscription_error") {
                this.failSubscription(channelName, data);
            }
            const listeners = events.get(eventName);
            if (!listeners) return;
            const snapshot = (listeners.snapshot ??= [...listeners.active]);
            snapshot.forEach(listener => listener.next(data));
        });

        this.subscriptions.set(channelName, events);
        return events;
    }
}
