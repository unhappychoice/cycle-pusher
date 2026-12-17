import {InternalListener, InternalProducer, MemoryStream, Stream} from "xstream";

type VersionedState<T> = {
    state: T;
    version: number;
};

export class StateStream<T> extends MemoryStream<T> {
    private latest: T | undefined;
    private pending: VersionedState<T>[] | undefined;
    private version = 0;
    private readonly replayed = new WeakMap<InternalListener<T>, VersionedState<T>>();

    constructor(
        producer: InternalProducer<T>,
        private readonly listenerError: string,
        private readonly currentState?: () => T | undefined
    ) {
        super(producer);
    }

    public override _add(listener: InternalListener<T>): void {
        this.replayed.delete(listener);
        // Starting the producer can synchronously publish the initial state.
        const state = this.currentState ? this.currentState() : this.latest;
        const version = this.version;
        Stream.prototype._add.call(this, listener);
        if (state !== undefined) {
            this.replayed.set(listener, {state, version});
            this.notify(listener, state);
        }
    }

    public override _n(state: T): void {
        this.latest = state;
        const notification = {state, version: ++this.version};
        if (this.pending) {
            this.pending.push(notification);
            return;
        }

        const pending = (this.pending = [notification]);
        try {
            for (const update of pending) {
                const listeners = this._ils.slice();
                if (this._d) this.notify(this._dl, update.state);
                for (const listener of listeners) {
                    if (pending.length === 0) break;
                    this.deliver(listener, update);
                }
            }
        } finally {
            this.pending = undefined;
        }
    }

    public override _stopNow(): void {
        this.latest = undefined;
        super._stopNow();
    }

    public override _x(): void {
        this.latest = undefined;
        if (this.pending) this.pending.length = 0;
        super._x();
    }

    private deliver(listener: InternalListener<T>, update: VersionedState<T>): void {
        const replay = this.replayed.get(listener);
        if (replay) {
            if (update.version <= replay.version) return;
            this.replayed.delete(listener);
            // A subscription snapshot can be committed before its notification is queued.
            if (this.currentState && update.state === replay.state) return;
        }
        this.notify(listener, update.state);
    }

    private notify(listener: InternalListener<T>, state: T): void {
        try {
            listener._n(state);
        } catch (error) {
            console.error(this.listenerError, error);
        }
    }
}
