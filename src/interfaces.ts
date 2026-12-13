import Stream, {MemoryStream} from "xstream";

export interface PusherSource {
    connectionState(): MemoryStream<ConnectionState>;
    /** Emits when the active transport closes or the connection resets its channel subscriptions. */
    selectChannelResets(): Stream<void>;
    selectSubscriptionState(channelName: string): MemoryStream<SubscriptionState>;
    select(channelName: string, eventName: string): Stream<any>;
    selectWithMetadata(channelName: string, eventName: string): Stream<EventWithMetadata>;
    selectSendErrors(channelName: string): Stream<SendError>;
    selectMembers(channelName: string): Stream<Member[]>;
    selectMemberAdded(channelName: string): Stream<Member>;
    selectMemberRemoved(channelName: string): Stream<Member>;
    releaseOutboundChannel(channelName: string): void;
    isolateSink(sink: Stream<PayloadInput>, scope: string): Stream<PayloadInput>;
    isolateSource(source: PusherSource, scope: string): PusherSource;
}

export type ConnectionState =
    "initialized" | "connecting" | "connected" | "unavailable" | "failed" | "disconnected";

export type SubscriptionState =
    | {readonly status: "joining"}
    | {readonly status: "ready"}
    | {readonly status: "failed"; readonly cause: unknown};

export interface EventWithMetadata {
    data: any;
    metadata: {user_id?: string};
}

export interface PayloadOutput {
    channelName: string;
    eventName: string;
    data: any;
}

export interface PayloadInput {
    channelName: string;
    /** Outgoing event names must start with `client-`. */
    eventName: string;
    data: any;
}

export type SendFailure =
    | {payload: Omit<PayloadInput, "eventName"> & {eventName?: unknown}; reason: "invalid-event-name"}
    | {payload: PayloadInput; reason: "channel-not-found" | "trigger-rejected"}
    | {payload: PayloadInput; reason: "trigger-error"; error: unknown};

export interface Member {
    id: string;
    info: any;
}

export interface SendError {
    payload: PayloadInput;
    reason:
        | "channel-not-registered"
        | "public-channel"
        | "connection-unavailable"
        | "subscription-error"
        | "queue-overflow"
        | "trigger-rejected"
        | "trigger-error";
    cause?: unknown;
}
