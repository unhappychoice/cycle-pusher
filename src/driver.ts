import {Driver} from "@cycle/run";
import Pusher, {Options} from "pusher-js";
import Stream from "xstream";
import {PayloadInput, PusherSource} from "./interfaces";
import {MainPusherSource} from "./MainPusherSource";

export const makePusherDriver = (
    app_key: string,
    configuration: Options
): Driver<Stream<PayloadInput>, PusherSource> => {
    const socket = new Pusher(app_key, configuration);

    return (payload$: Stream<PayloadInput>): PusherSource => {
        const source = new MainPusherSource(socket);
        payload$.subscribe({
            next: payload => {
                if (payload) {
                    source.send(payload);
                }
            },
            error: () => {},
            complete: () => {}
        });
        return source;
    };
};
