import {InternalListener, InternalProducer, MemoryStream, Stream} from "xstream";
import {completeStream} from "./completeStream";

type VersionedState<T> = {
    state: T;
    version: number;
};

export class StateStream<T> extends MemoryStream<T> {
    private latest: T | undefined;
    private prepared = false;
    private dispatching = false;
    private pending: Set<VersionedState<T>> | undefined;
    private resumeTimer: ReturnType<typeof setTimeout> | undefined;
    private remaining: number;
    private version = 0;
    private replayed = new WeakMap<InternalListener<T>, VersionedState<T>>();

    constructor(
        producer: InternalProducer<T>,
        private readonly listenerError: string,
        private readonly currentState?: () => T | undefined,
        private readonly batchSize = Infinity
    ) {
        super(producer);
        this.remaining = batchSize;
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
        if (this.dispatching || this.pending) {
            (this.pending ??= new Set()).add({state, version: this.version});
            return;
        }

        this.dispatching = true;
        try {
            this.deliver(state, this.version);
        } finally {
            this.dispatching = false;
        }
        this.drainPending();
    }

    public override _stopNow(): void {
        this.resetDelivery();
        super._stopNow();
    }

    public override _c(): void {
        completeStream(this, this._ils, this._d && this._dl, this._stopID);
    }

    public override _x(): void {
        this.resetDelivery();
        this.dispatching = false;
        super._x();
    }

    protected prepareState(state: T): void {
        // Reserve this transition's version for listeners joining before dispatch.
        this.version++;
        this.latest = state;
        this.prepared = true;
    }

    private drainPending(): void {
        const pending = this.pending;
        if (!pending) return;
        // Separate reentrant chains share the same allowance until the next turn.
        if (this.batchSize !== Infinity) this.resumeTimer ??= setTimeout(() => this.resumeDelivery(), 0);
        this.dispatching = true;
        try {
            for (const update of pending) {
                if (!this.remaining) break;
                this.remaining--;
                pending.delete(update);
                this.deliver(update.state, update.version);
            }
        } finally {
            this.dispatching = false;
            if (!pending.size) this.pending = undefined;
        }
    }

    private resumeDelivery(): void {
        this.resumeTimer = undefined;
        this.remaining = this.batchSize;
        this.drainPending();
    }

    private resetDelivery(): void {
        clearTimeout(this.resumeTimer);
        this.resumeTimer = undefined;
        this.remaining = this.batchSize;
        this.pending?.clear();
        this.pending = undefined;
        this.prepared = false;
        this.latest = undefined;
        this.replayed = new WeakMap();
    }

    private deliver(state: T, version: number): void {
        if (this._ils.length === 1 && !this._d) {
            const listener = this._ils[0]!;
            if (this.shouldDeliver(listener, state, version)) this.notify(listener, state);
            return;
        }

        // Resolve replays before callbacks can remove listeners and clear their records.
        const listeners = this._ils.filter(listener => this.shouldDeliver(listener, state, version));
        if (this._d) this.notify(this._dl, state);
        for (const listener of listeners) {
            if (!this.dispatching) break;
            // A listener re-added during dispatch already received the latest state.
            if (!this.replayed.has(listener)) this.notify(listener, state);
        }
    }

    private shouldDeliver(listener: InternalListener<T>, state: T, version: number): boolean {
        const replay = this.replayed.get(listener);
        if (!replay) return true;
        // A subscription snapshot can be committed before its notification is queued.
        const sameSnapshot = this.currentState && state === replay.state;
        if (version <= replay.version && !sameSnapshot) return false;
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
