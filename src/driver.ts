import {Driver} from "@cycle/run";
import {Options} from "pusher-js";
import Stream from "xstream";
import {PayloadInput, PusherSource, SendFailure} from "./interfaces";
import {MainPusherSource} from "./MainPusherSource";
import {installChannelAuthorization, resolveChannelAuthorization} from "./authorization";
import {createPusherClient} from "./network";

export const makePusherDriver = (
    app_key: string,
    configuration: Options,
    onSendFailure?: (failure: SendFailure) => void
): Driver<Stream<PayloadInput>, PusherSource> => {
    const reportSendFailure = onSendFailure
        ? (failure: SendFailure) => notifySendFailure(onSendFailure, failure)
        : undefined;

    return (payload$: Stream<PayloadInput>): PusherSource => {
        const {options, builtInAuthorization} = resolveChannelAuthorization(configuration);
        const {socket, releaseNetworkCallbacks} = createPusherClient(app_key, options);
        const disposeAuthorization = installChannelAuthorization(socket, builtInAuthorization);
        const source = new MainPusherSource(
            socket,
            reportSendFailure,
            releaseNetworkCallbacks,
            disposeAuthorization
        );
        source.attachSink(
            payload$.subscribe({
                next: payload => {
                    if (!payload) return;
                    const {eventName} = payload;
                    if (typeof eventName !== "string" || !eventName.startsWith("client-")) {
                        reportSendFailure?.({payload, reason: "invalid-event-name"});
                        return;
                    }
                    source.send(payload);
                },
                error: () => {},
                complete: () => {}
            })
        );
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
