import Pusher, {PresenceChannel} from "pusher-js";
import Stream, {Listener} from "xstream";
import {Member, PayloadInput, PusherSource} from "./interfaces";
import {isolatePusherSink, isolatePusherSource} from "./isolation";
import {
    isMemberEvent,
    MEMBER_ADDED,
    MEMBER_REMOVED,
    SUBSCRIPTION_SUCCEEDED,
    toMember,
    toMembers
} from "./members";

interface EventListeners {
    active: Set<Listener<any>>;
    snapshot?: readonly Listener<any>[];
}

type ChannelListeners = Map<string, EventListeners>;
const SUBSCRIPTION_ERROR = "pusher:subscription_error";

export class MainPusherSource implements PusherSource {
    private pusher: Pusher;
    private subscriptions = new Map<string, ChannelListeners>();
    private pendingErrors = new Map<string, any>();
    private subscribing = new Set<string>();
    private memberStreams = new Map<string, Stream<Member[]>>();

    constructor(pusher: Pusher) {
        this.pusher = pusher;
    }

    public select(channelName: string, eventName: string): Stream<any> {
        const events$ = this.selectEvent(this.bindChannel(channelName), channelName, eventName);
        return isMemberEvent(eventName) ? events$.map(toMember) : events$;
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

    private channelMembers(channelName: string, events: ChannelListeners): Stream<Member[]> {
        const existing$ = this.memberStreams.get(channelName);
        if (existing$) return existing$;

        const changes$ = Stream.merge(
            this.selectEvent(events, channelName, SUBSCRIPTION_SUCCEEDED),
            this.selectEvent(events, channelName, MEMBER_ADDED),
            this.selectEvent(events, channelName, MEMBER_REMOVED)
        ).map(() => this.readMembers(channelName));

        this.memberStreams.set(channelName, changes$);
        return changes$;
    }

    private requirePresenceChannel(channelName: string): void {
        if (!channelName.startsWith("presence-")) {
            throw new Error(`Cannot select members of "${channelName}". A presence channel is required.`);
        }
    }

    private selectEvent(events: ChannelListeners, channelName: string, eventName: string): Stream<any> {
        let activeListener: Listener<any>;

        return Stream.create({
            start: listener => {
                activeListener = listener;
                let listeners = events.get(eventName);
                if (!listeners) {
                    listeners = {active: new Set()};
                    events.set(eventName, listeners);
                }
                listeners.active.add(listener);
                listeners.snapshot = undefined;
                if (eventName === SUBSCRIPTION_ERROR && this.pendingErrors.has(channelName)) {
                    const data = this.pendingErrors.get(channelName);
                    this.pendingErrors.delete(channelName);
                    listener.next(data);
                }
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

        const events = this.subscriptions.get(channelName) ?? this.bindChannelEvents(channelName);
        const alreadySubscribing = this.subscribing.has(channelName);
        this.subscribing.add(channelName);
        try {
            this.pusher.subscribe(channelName);
        } finally {
            if (!alreadySubscribing) this.subscribing.delete(channelName);
        }
        return events;
    }

    private bindChannelEvents(channelName: string): ChannelListeners {
        const events: ChannelListeners = new Map();
        const channel = this.pusher.channels.add(channelName, this.pusher);
        channel.bind_global((eventName: string, data: any) => {
            const listeners = events.get(eventName);
            if (eventName === SUBSCRIPTION_ERROR && !listeners && this.subscribing.has(channelName)) {
                if (!this.pendingErrors.has(channelName)) this.pendingErrors.set(channelName, data);
                return;
            }
            if (eventName === SUBSCRIPTION_ERROR || eventName === SUBSCRIPTION_SUCCEEDED) {
                this.pendingErrors.delete(channelName);
            }
            if (!listeners) return;
            const snapshot = (listeners.snapshot ??= [...listeners.active]);
            snapshot.forEach(listener => listener.next(data));
        });

        this.subscriptions.set(channelName, events);
        return events;
    }
}
