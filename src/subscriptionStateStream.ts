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
}
