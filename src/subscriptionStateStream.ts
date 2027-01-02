import {InternalProducer} from "xstream";
import {SubscriptionState} from "./interfaces";
import {StateStream} from "./stateStream";

const STATE_BATCH_SIZE = 100;

export class SubscriptionStateStream extends StateStream<SubscriptionState> {
    constructor(
        currentState: () => SubscriptionState | undefined,
        producer: InternalProducer<SubscriptionState>
    ) {
        super(producer, "Pusher receive selector threw", currentState, STATE_BATCH_SIZE);
    }
}
