import {InternalListener, InternalProducer, MemoryStream, Stream} from "xstream";
import {completeStream} from "./completeStream";
import {ConnectionState} from "./interfaces";

export class ConnectionStateStream extends MemoryStream<ConnectionState> {
    private readonly dispatch = new ListenerDispatch<ConnectionState>();
    private latest: ConnectionState | undefined;
    private replayedDuringReset: WeakSet<InternalListener<ConnectionState>> | undefined;

    public prepareReset(state: ConnectionState): void {
        this.latest = state;
        this.replayedDuringReset = new WeakSet();
    }

    public override _add(listener: InternalListener<ConnectionState>): void {
        // Starting the producer can synchronously publish the initial state.
        const replay = this.latest;
        Stream.prototype._add.call(this, listener);
        if (replay !== undefined) {
            this.replayedDuringReset?.add(listener);
            this.notify(listener, replay);
        }
    }

    public override _n(state: ConnectionState): void {
        const replayed = state === this.latest ? this.replayedDuringReset : undefined;
        this.replayedDuringReset = undefined;
        this.latest = state;
        this.dispatch.send(this._ils, this._d && this._dl, listener => {
            if (!replayed?.has(listener)) this.notify(listener, state);
        });
    }

    public override _stopNow(): void {
        this.latest = undefined;
        this.replayedDuringReset = undefined;
        super._stopNow();
    }

    public override _c(): void {
        completeStream(this, this._ils, this._d && this._dl);
    }

    public override _x(): void {
        this.dispatch.invalidate();
        this.latest = undefined;
        this.replayedDuringReset = undefined;
        super._x();
    }

    private notify(listener: InternalListener<ConnectionState>, state: ConnectionState): void {
        try {
            listener._n(state);
        } catch (error) {
            console.error("Pusher connection state listener threw", error);
        }
    }
}

export class IsolatedStream<T> extends Stream<T> {
    private readonly dispatch = new ListenerDispatch<T>();

    constructor(
        producer: InternalProducer<T>,
        private readonly onError?: (error: unknown) => void
    ) {
        super(producer);
    }

    public override _n(value: T): void {
        this.dispatch.send(this._ils, this._d && this._dl, listener => {
            try {
                listener._n(value);
            } catch (error) {
                this.onError?.(error);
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

export function receiveStream<T>(stream: Stream<T>): Stream<T> {
    // Reuse the fresh selector's final producer so isolation adds no subscription or deferred stop.
    return new IsolatedStream(stream._prod, error => console.error("Pusher receive selector threw", error));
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
