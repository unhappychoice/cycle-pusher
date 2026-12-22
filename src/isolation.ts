import Stream, {MemoryStream} from "xstream";
import {
    ConnectionState,
    EventWithMetadata,
    Member,
    PayloadInput,
    PusherSource,
    SendError,
    SubscriptionState
} from "./interfaces";
import {scopeChannelName, scopePayload, validateBaseChannelName} from "./scope";
import {selectorStream} from "./selectorStream";

export const isolatePusherSink = (sink: Stream<PayloadInput>, scope: string): Stream<PayloadInput> =>
    sink.filter(payload => payload != null).map(scopePayload(scope));

type GuardSendErrorReplay = (stream: Stream<SendError>) => Stream<SendError>;

export const isolatePusherSource = (
    source: PusherSource,
    scope: string,
    guardSendErrorReplay: GuardSendErrorReplay
): PusherSource => new ScopedPusherSource(source, scope, guardSendErrorReplay);

class ScopedPusherSource implements PusherSource {
    private source: PusherSource;
    private scoped: (channelName: string) => string;

    constructor(
        source: PusherSource,
        scope: string,
        private readonly guardSendErrorReplay: GuardSendErrorReplay
    ) {
        const scoped = scopeChannelName(scope);
        if (source instanceof ScopedPusherSource) {
            this.source = source.source;
            this.scoped = channelName => source.scoped(scoped(channelName));
        } else {
            this.source = source;
            this.scoped = scoped;
        }
    }

    public selectChannelResets(): Stream<void> {
        return this.source.selectChannelResets();
    }

    public connectionState(): MemoryStream<ConnectionState> {
        return this.source.connectionState();
    }

    public selectSubscriptionState(channelName: string): MemoryStream<SubscriptionState> {
        return this.source.selectSubscriptionState(this.resolveChannelName(channelName));
    }

    public select(channelName: string, eventName: string): Stream<any> {
        return this.source.select(this.resolveChannelName(channelName), eventName);
    }

    public selectWithMetadata(channelName: string, eventName: string): Stream<EventWithMetadata> {
        return this.source.selectWithMetadata(this.resolveChannelName(channelName), eventName);
    }

    public selectSendErrors(channelName: string): Stream<SendError> {
        const errors = this.source.selectSendErrors(this.resolveChannelName(channelName)).map(error => ({
            ...error,
            payload: {...error.payload, channelName}
        }));
        return this.guardSendErrorReplay(selectorStream(errors));
    }

    public selectMembers(channelName: string): Stream<Member[]> {
        return this.source.selectMembers(this.resolveChannelName(channelName));
    }

    public selectMemberAdded(channelName: string): Stream<Member> {
        return this.source.selectMemberAdded(this.resolveChannelName(channelName));
    }

    public selectMemberRemoved(channelName: string): Stream<Member> {
        return this.source.selectMemberRemoved(this.resolveChannelName(channelName));
    }

    public releaseOutboundChannel(channelName: string): void {
        this.source.releaseOutboundChannel(this.resolveChannelName(channelName));
    }

    public isolateSink(sink: Stream<PayloadInput>, scope: string): Stream<PayloadInput> {
        return isolatePusherSink(sink, scope);
    }

    public isolateSource(source: PusherSource, scope: string): PusherSource {
        return isolatePusherSource(source, scope, this.guardSendErrorReplay);
    }

    private resolveChannelName(channelName: string): string {
        validateBaseChannelName(channelName);
        return this.scoped(channelName);
    }
}
