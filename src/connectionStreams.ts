import {InternalProducer, Stream} from "xstream";
import {ConnectionState} from "./interfaces";
import {StateStream} from "./stateStream";

export class ConnectionStateStream extends StateStream<ConnectionState> {
    constructor(producer: InternalProducer<ConnectionState>) {
        super(producer, "Pusher connection state listener threw");
    }
}

export class ChannelResetStream extends Stream<void> {
    public override _n(): void {
        const listeners = this._ils.slice();
        if (this._d) listeners.unshift(this._dl);
        listeners.forEach(listener => {
            try {
                listener._n(undefined);
            } catch {
                // Keep reset observer failures out of Pusher's connection dispatch.
            }
        });
    }
}
