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
        payload$.subscribe({
            next: payload => {
                if (!payload) return;

                const {channelName, eventName, data} = payload;
                if (typeof eventName !== "string" || !eventName.startsWith("client-")) {
                    onSendFailure?.({payload, reason: "invalid-event-name"});
                    return;
                }

                socket.channel(channelName).trigger(eventName, data);
            },
            error: () => {},
            complete: () => {}
        });
        return new MainPusherSource(socket);
    };
};
