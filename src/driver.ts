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
        const source = new MainPusherSource(socket);
        payload$.subscribe({
            next: payload => {
                if (!payload) return;
                const failure = source.send(payload, onSendFailure);
                if (failure) onSendFailure?.(failure);
            },
            error: () => {},
            complete: () => {}
        });
        return source;
    };
};
