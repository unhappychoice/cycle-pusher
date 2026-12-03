import Pusher from "pusher-js";
import {PayloadInput, SendFailure} from "./interfaces";
import {SUBSCRIPTION_SUCCEEDED} from "./members";

type Channel = ReturnType<Pusher["channel"]>;
type ReportFailure = (failure: SendFailure) => void;
const pendingSends = new WeakMap<Channel, PendingSend[]>();
const SUBSCRIPTION_ERROR = "pusher:subscription_error";

export function waitsForSubscription({channelName, eventName}: PayloadInput): boolean {
    return (
        eventName.startsWith("client-") &&
        (channelName.startsWith("presence-") ||
            (channelName.startsWith("private-") && !channelName.startsWith("private-encrypted-")))
    );
}

export function sendWhenSubscribed(
    pusher: Pusher,
    channel: Channel,
    payload: PayloadInput,
    report?: ReportFailure
): SendFailure | undefined {
    const pending = pendingSends.get(channel);
    if (pending) {
        pending.push({payload, report});
        return;
    }
    if (channel.subscribed) return trigger(channel, payload);

    const reject = watchSubscription(channel, [{payload, report}]);
    try {
        pusher.subscribe(payload.channelName);
    } catch (error) {
        reject(error);
    }
    return undefined;
}

export function trigger(channel: Channel, payload: PayloadInput): SendFailure | undefined {
    try {
        return channel.trigger(payload.eventName, payload.data) === false
            ? {payload, reason: "trigger-rejected"}
            : undefined;
    } catch (error) {
        return {payload, reason: "trigger-error", error};
    }
}

function watchSubscription(channel: Channel, pending: PendingSend[]): (error: unknown) => void {
    const cleanup = () => {
        pendingSends.delete(channel);
        channel.unbind(SUBSCRIPTION_SUCCEEDED, onSuccess);
        channel.unbind(SUBSCRIPTION_ERROR, onError);
    };
    const onSuccess = () => {
        cleanup();
        const results = pending.map(({payload, report}) => ({failure: trigger(channel, payload), report}));
        results.forEach(({failure, report}) => {
            if (failure) report?.(failure);
        });
    };
    const onError = (error: unknown) => {
        if (pendingSends.get(channel) !== pending) return;
        // A synchronous authorization throw bypasses Pusher's pending-state reset.
        channel.subscriptionPending = false;
        cleanup();
        pending.forEach(({payload, report}) => report?.({payload, reason: "subscription-error", error}));
    };

    pendingSends.set(channel, pending);
    channel.bind(SUBSCRIPTION_SUCCEEDED, onSuccess);
    channel.bind(SUBSCRIPTION_ERROR, onError);
    return onError;
}

interface PendingSend {
    payload: PayloadInput;
    report?: ReportFailure;
}
