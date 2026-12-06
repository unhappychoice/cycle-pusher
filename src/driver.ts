import {Driver} from "@cycle/run";
import {Options} from "pusher-js";
import Stream from "xstream";
import {PayloadInput, PusherSource, SendFailure} from "./interfaces";
import {MainPusherSource} from "./MainPusherSource";
import {createPusherClient} from "./network";

import {withChannelAuthorizationTimeout} from "./authorization";

export const makePusherDriver = (
    app_key: string,
    configuration: Options,
    onSendFailure?: (failure: SendFailure) => void
): Driver<Stream<PayloadInput>, PusherSource> => {
    const reportSendFailure = onSendFailure
        ? (failure: SendFailure) => notifySendFailure(onSendFailure, failure)
        : undefined;

    return (payload$: Stream<PayloadInput>): PusherSource => {
        const {socket, releaseNetworkCallbacks} = createPusherClient(app_key, configuration);
        socket.config.channelAuthorizer = withChannelAuthorizationTimeout(socket, configuration);
        const source = new MainPusherSource(socket, reportSendFailure, releaseNetworkCallbacks);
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
