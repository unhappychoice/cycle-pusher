import {InternalListener, InternalProducer, MemoryStream, Stream} from "xstream";
import {SubscriptionState} from "./interfaces";

type VersionedState = {
    state: SubscriptionState;
    version: number;
};

export class SubscriptionStateStream extends MemoryStream<SubscriptionState> {
    private pending: Set<VersionedState> | undefined;
    private version = 0;
    private readonly replayed = new WeakMap<InternalListener<SubscriptionState>, VersionedState>();

    constructor(
        private readonly currentState: () => SubscriptionState | undefined,
        producer: InternalProducer<SubscriptionState>
    ) {
        super(producer);
    }

    public override _add(listener: InternalListener<SubscriptionState>): void {
        this.replayed.delete(listener);
        const state = this.currentState();
        const version = this.version;
        Stream.prototype._add.call(this, listener);
        if (state) {
            this.replayed.set(listener, {state, version});
            this.notify(listener, state);
        }
    }

    public override _n(state: SubscriptionState): void {
        const notification = {state, version: ++this.version};
        if (this.pending) {
            this.pending.add(notification);
            return;
        }

        const pending = (this.pending = new Set([notification]));
        try {
            for (const update of pending) {
                const listeners = this._ils.slice();
                if (this._d) this.notify(this._dl, update.state);
                for (const listener of listeners) {
                    if (pending.size === 0) break;
                    this.deliver(listener, update);
                }
                pending.delete(update);
            }
        } finally {
            this.pending = undefined;
        }
    }

    public override _c(): void {
        const listeners = this._ils.slice();
        if (this._d) listeners.unshift(this._dl);
        this._x();

        const errors: unknown[] = [];
        for (const listener of listeners) {
            try {
                listener._c();
            } catch (error) {
                errors.push(error);
            }
        }
        if (errors.length) throw errors[0];
    }

    public override _x(): void {
        this.pending?.clear();
        super._x();
    }

    private deliver(listener: InternalListener<SubscriptionState>, update: VersionedState): void {
        const replay = this.replayed.get(listener);
        if (replay) {
            // A committed state can be replayed before its notification is queued.
            if (update.version <= replay.version && update.state !== replay.state) return;
            this.replayed.delete(listener);
            if (update.state === replay.state) return;
        }
        this.notify(listener, update.state);
    }

    private notify(listener: InternalListener<SubscriptionState>, state: SubscriptionState): void {
        try {
            listener._n(state);
        } catch (error) {
            console.error("Pusher receive selector threw", error);
        }
    }
}
