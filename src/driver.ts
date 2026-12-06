import {Driver} from "@cycle/run";
import Pusher, {Options} from "pusher-js";
import Stream from "xstream";
import {PayloadInput, PusherSource, SendFailure} from "./interfaces";
import {MainPusherSource} from "./MainPusherSource";
import {installChannelAuthorization, resolveChannelAuthorization} from "./authorization";
import {createPusherClient} from "./network";

declare const console: {error(message: string, error: unknown): void};

export const makePusherDriver = (
    app_key: string,
    configuration: Options,
    onSendFailure?: (failure: SendFailure) => void
): Driver<Stream<PayloadInput>, PusherSource> => {
    return (payload$: Stream<PayloadInput>): PusherSource => {
        const {options, ajaxOptions} = resolveChannelAuthorization(configuration);
        const {socket, releaseNetworkCallbacks} = createPusherClient(app_key, options);
        const disposeAuthorization = installChannelAuthorization(socket, ajaxOptions);
        const source = new MainPusherSource(
            socket,
            () => {
                disposeAuthorization();
                subscription.unsubscribe();
            },
            releaseNetworkCallbacks
        );
        const subscription = payload$.subscribe({
            next: payload => {
                if (!payload) return;
                const failure = sendPayload(socket, source, payload);
                if (failure && onSendFailure) notifySendFailure(onSendFailure, failure);
            },
            error: () => {},
            complete: () => {}
        });
        return source;
    };
};

const notifySendFailure = (callback: (failure: SendFailure) => void, failure: SendFailure): void => {
    try {
        callback(failure);
    } catch (error) {
        console.error("Pusher onSendFailure callback threw", error);
    }
};

const sendPayload = (
    socket: Pusher,
    source: MainPusherSource,
    payload: PayloadInput
): SendFailure | undefined => {
    const {eventName} = payload;
    if (typeof eventName !== "string" || !eventName.startsWith("client-")) {
        return {payload, reason: "invalid-event-name"};
    }

    const channel = socket.channel(payload.channelName);
    if (typeof channel?.trigger !== "function" || channel.subscriptionCancelled) {
        return {payload, reason: "channel-not-found"};
    }

    try {
        if (channel.trigger(eventName, payload.data) === false) {
            return {payload, reason: "trigger-rejected"};
        }
    } catch (error) {
        return {payload, reason: "trigger-error", error};
    }

    source.retainChannel(payload.channelName);
    return undefined;
};
