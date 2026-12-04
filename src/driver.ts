import {Driver} from "@cycle/run";
import Pusher, {Options} from "pusher-js";
import Stream from "xstream";
import {PayloadInput, PusherSource, SendFailure} from "./interfaces";
import {MainPusherSource} from "./MainPusherSource";

export const makePusherDriver = (
    app_key: string,
    configuration: Options,
    onSendFailure?: (failure: SendFailure) => void
): Driver<Stream<PayloadInput>, PusherSource> => {
    const socket = new Pusher(app_key, configuration);

    return (payload$: Stream<PayloadInput>): PusherSource => {
        const source = new MainPusherSource(socket, onSendFailure);
        payload$.subscribe({
            next: payload => {
                if (!payload) return;
                const {eventName} = payload;
                if (typeof eventName !== "string" || !eventName.startsWith("client-")) {
                    onSendFailure?.({payload, reason: "invalid-event-name"});
                    return;
                }
                source.send(payload);
            },
            error: () => {},
            complete: () => {}
        });
        return source;
    };
};
