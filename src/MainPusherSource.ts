import Pusher, {Channel, PresenceChannel} from "pusher-js";
import Stream from "xstream";
import {Member, PayloadInput, PayloadOutput, PusherSource, SendError} from "./interfaces";
import {isolatePusherSink, isolatePusherSource} from "./isolation";
import {isMembershipEvent, MEMBER_ADDED, MEMBER_REMOVED, SUBSCRIPTION_SUCCEEDED, toMembers} from "./members";

declare function setTimeout(callback: () => void, delay: number): unknown;

const UNAVAILABLE_STATES = ["unavailable", "failed", "disconnected"];

export class MainPusherSource implements PusherSource {
    private events: Stream<PayloadOutput>;
    private pusher: Pusher;
    private subscriptions: string[] = [];
    private failedSubscriptions = new Set<string>();
    private pending = new Map<string, PayloadInput[]>();
    private draining = new Set<string>();
    private sendErrors = new Map<string, Stream<SendError>>();
    private reportingSendError = false;

    constructor(pusher: Pusher) {
        this.events = Stream.create<PayloadOutput>();
        this.pusher = pusher;
        ["connecting", "disconnected"].forEach(state => {
            pusher.connection.bind(state, () => this.failedSubscriptions.clear());
        });
        UNAVAILABLE_STATES.forEach(state => {
            pusher.connection.bind(state, () => this.failPending(state));
        });
    }

    public select(channelName: string, eventName: string): Stream<any> {
        return this.channelEvents(channelName)
            .filter(event => event.eventName == eventName)
            .map(event => event.data);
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
        if (!channel) {
            this.report({payload, reason: "channel-not-registered"});
        } else if (this.connectionUnavailable()) {
            this.report({payload, reason: "connection-unavailable", cause: this.pusher.connection.state});
        } else if (
            !channel.subscribed &&
            !channel.subscriptionPending &&
            this.failedSubscriptions.has(payload.channelName)
        ) {
            this.report({payload, reason: "subscription-error"});
        } else {
            if (queued) queued.push(payload);
            else this.pending.set(payload.channelName, [payload]);
            this.drain(channel, payload.channelName);
        }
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

    private trigger(channel: Channel, payload: PayloadInput): void {
        let accepted: boolean;
        try {
            accepted = channel.trigger(payload.eventName, payload.data);
        } catch (cause) {
            this.report({payload, reason: "trigger-error", cause});
            return;
        }
        if (!accepted) this.report({payload, reason: "trigger-rejected"});
    }

    private report(error: SendError): void {
        if (this.reportingSendError) {
            setTimeout(() => this.report(error), 0);
            return;
        }

        this.reportingSendError = true;
        try {
            this.selectSendErrors(error.payload.channelName).shamefullySendNext(error);
        } finally {
            this.reportingSendError = false;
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
        // A synchronous authorization failure can occur before the listener is bound.
        if (
            this.pusher.connection.state === "connected" &&
            !channel.subscribed &&
            !channel.subscriptionPending
        ) {
            this.failedSubscriptions.add(channelName);
        }

        channel.bind_global((eventName: string, data: any) => {
            if (eventName === SUBSCRIPTION_SUCCEEDED) {
                this.failedSubscriptions.delete(channelName);
                this.drain(channel, channelName);
            } else if (eventName === "pusher:subscription_error") {
                this.failSubscription(channelName, data);
            }
            this.events.shamefullySendNext({channelName, eventName, data});
        });

        this.subscriptions.push(channelName);
    }
}
