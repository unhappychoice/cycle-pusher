import {InternalListener, InternalProducer, MemoryStream, Stream} from "xstream";
import {completeStream} from "./completeStream";

type VersionedState<T> = {
    state: T;
    version: number;
};

export class StateStream<T> extends MemoryStream<T> {
    private latest: T | undefined;
    private prepared = false;
    private pending: Set<VersionedState<T>> | undefined;
    private version = 0;
    private replayed = new WeakMap<InternalListener<T>, VersionedState<T>>();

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

    public override _remove(listener: InternalListener<T>): void {
        this.replayed.delete(listener);
        super._remove(listener);
    }

    public override _n(state: T): void {
        if (!this.prepared || state !== this.latest) this.version++;
        this.prepared = false;
        this.latest = state;
        const notification = {state, version: this.version};
        if (this.pending) {
            this.pending.add(notification);
            return;
        }

        const pending = (this.pending = new Set([notification]));
        try {
            for (const update of pending) {
                // Resolve replays before callbacks can remove listeners and clear their records.
                const listeners = this._ils.filter(listener => this.shouldDeliver(listener, update));
                if (this._d) this.notify(this._dl, update.state);
                for (const listener of listeners) {
                    if (pending.size === 0) break;
                    // A listener re-added during dispatch already received the latest state.
                    if (!this.replayed.has(listener)) this.notify(listener, update.state);
                }
                pending.delete(update);
            }
        } finally {
            this.pending = undefined;
        }
    }

    public override _stopNow(): void {
        this.resetReplay();
        super._stopNow();
    }

    public override _c(): void {
        completeStream(this, this._ils, this._d && this._dl, this._stopID);
    }

    public override _x(): void {
        this.resetReplay();
        this.pending?.clear();
        super._x();
    }

    protected prepareState(state: T): void {
        // Reserve this transition's version for listeners joining before dispatch.
        this.version++;
        this.latest = state;
        this.prepared = true;
    }

    private resetReplay(): void {
        this.prepared = false;
        this.latest = undefined;
        this.replayed = new WeakMap();
    }

    private shouldDeliver(listener: InternalListener<T>, update: VersionedState<T>): boolean {
        const replay = this.replayed.get(listener);
        if (!replay) return true;
        // A subscription snapshot can be committed before its notification is queued.
        const sameSnapshot = this.currentState && update.state === replay.state;
        if (update.version <= replay.version && !sameSnapshot) return false;
        this.replayed.delete(listener);
        return !sameSnapshot;
    }

    private notify(listener: InternalListener<T>, state: T): void {
        try {
            listener._n(state);
        } catch (error) {
            console.error(this.listenerError, error);
        }
    }
}
