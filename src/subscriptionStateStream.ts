import {InternalProducer} from "xstream";
import {SubscriptionState} from "./interfaces";
import {StateStream} from "./stateStream";

export class SubscriptionStateStream extends StateStream<SubscriptionState> {
    constructor(
        currentState: () => SubscriptionState | undefined,
        producer: InternalProducer<SubscriptionState>
    ) {
        super(producer, "Pusher receive selector threw", currentState);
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
}
