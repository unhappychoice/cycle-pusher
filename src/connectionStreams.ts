import {InternalListener, InternalProducer, Stream} from "xstream";
import {completeStream} from "./completeStream";
import {ConnectionState} from "./interfaces";
import {StateStream} from "./stateStream";

export class ConnectionStateStream extends StateStream<ConnectionState> {
    constructor(producer: InternalProducer<ConnectionState>) {
        super(producer, "Pusher connection state listener threw");
    }

    public prepareTransition(state: ConnectionState): void {
        this.prepareState(state);
    }
}

export class ChannelResetStream extends Stream<void> {
    private readonly dispatch = new ListenerDispatch<void>();

    public override _n(): void {
        this.dispatch.send(this._ils, this._d && this._dl, listener => {
            try {
                listener._n(undefined);
            } catch {
                // Keep reset observer failures out of Pusher's connection dispatch.
            }
        });
    }

    public override _c(): void {
        completeStream(this, this._ils, this._d && this._dl);
    }

    public override _x(): void {
        this.dispatch.invalidate();
        super._x();
    }
}

class ListenerDispatch<T> {
    private generation = 0;

    public send(
        listeners: InternalListener<T>[],
        debug: InternalListener<T> | false,
        notify: (listener: InternalListener<T>) => void
    ): void {
        const generation = this.generation;
        const snapshot = listeners.slice();
        if (debug) snapshot.unshift(debug);
        for (const listener of snapshot) {
            if (generation !== this.generation) break;
            notify(listener);
        }
    }

    public invalidate(): void {
        this.generation++;
    }
}
