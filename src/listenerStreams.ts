import {InternalListener, InternalProducer, Stream} from "xstream";
import {completeStream} from "./completeStream";
import {ConnectionState, SendError} from "./interfaces";
import {StateStream} from "./stateStream";

export class ConnectionStateStream extends StateStream<ConnectionState> {
    constructor(producer: InternalProducer<ConnectionState>) {
        super(producer, error => console.error("Pusher connection state listener threw", error));
    }

    public prepareTransition(state: ConnectionState): void {
        this.prepareState(state);
    }
}

export class SendErrorSelector extends StateStream<SendError> {
    public localChannelName?: string;

    constructor(producer: InternalProducer<SendError>) {
        super(producer, error => console.error("Pusher send error listener threw", error));
    }

    public prepareError(error: SendError): SendError {
        const channelName = this.localChannelName ?? error.payload.channelName;
        const snapshot = {...error, payload: {...error.payload, channelName}};
        this.prepareState(snapshot);
        return snapshot;
    }
}

export class IsolatedStream<T> extends Stream<T> {
    private readonly dispatch = new ListenerDispatch<T>();

    constructor(
        producer: InternalProducer<T>,
        private readonly onError?: () => void
    ) {
        super(producer);
    }

    public override _n(value: T): void {
        if (!this._d && this._ils.length === 1) {
            this.notify(this._ils[0]!, value);
            return;
        }
        this.dispatch.send(this._ils, this._d && this._dl, listener => this.notify(listener, value));
    }

    public override _c(): void {
        completeStream(this, this._ils, this._d && this._dl, this._stopID);
    }

    public override _x(): void {
        this.dispatch.invalidate();
        super._x();
    }

    private notify(listener: InternalListener<T>, value: T): void {
        try {
            listener._n(value);
        } catch {
            this.onError?.();
        }
    }
}

export function receiveStream<T>(stream: Stream<T>): Stream<T> {
    // Reuse the fresh selector's final producer so isolation adds no subscription or deferred stop.
    return new IsolatedStream(stream._prod, reportReceiveError);
}

export function reportReceiveError(): void {
    console.error("Pusher receive selector threw");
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
