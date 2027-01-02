import {Driver} from "@cycle/run";
import {Options} from "pusher-js";
import Stream from "xstream";
import {PayloadInput, PusherSource, SendFailure} from "./interfaces";
import {MainPusherSource} from "./MainPusherSource";
import {installAuthorization, resolveAuthorization} from "./authorization";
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
        const resolved = resolveAuthorization(configuration);
        const {socket, dispose} = createPusherClient(app_key, resolved.options);
        const authorization = installAuthorization(socket, resolved);
        const source = new MainPusherSource(socket, reportSendFailure, dispose, authorization);
        try {
            source.attachSink(
                payload$.subscribe({
                    next: payload => {
                        if (!payload) return;
                        source.send(payload);
                    },
                    error: () => {},
                    complete: () => {}
                })
            );
        } catch (error) {
            source.dispose();
            throw error;
        }
        return source;
    };
};

const notifySendFailure = (callback: (failure: SendFailure) => void, failure: SendFailure): void => {
    try {
        Promise.resolve(callback(failure)).catch(reportCallbackError);
    } catch (error) {
        reportCallbackError(error);
    }
};

const reportCallbackError = (error: unknown): void => {
    console.error("Pusher onSendFailure callback threw", error);
};
