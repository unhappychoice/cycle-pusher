import {InternalListener, MemoryStream, Stream} from "xstream";
import {ConnectionState} from "./interfaces";

export class ConnectionStateStream extends MemoryStream<ConnectionState> {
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
        const listeners = this._ils.filter(listener => !replayed?.has(listener));
        if (this._d) this.notify(this._dl, state);
        listeners.forEach(listener => this.notify(listener, state));
    }

    public override _stopNow(): void {
        this.latest = undefined;
        this.replayedDuringReset = undefined;
        super._stopNow();
    }

    public override _x(): void {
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
