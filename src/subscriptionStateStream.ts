import {InternalProducer} from "xstream";
import {SubscriptionState} from "./interfaces";
import {reportReceiveError} from "./listenerStreams";
import {StateStream} from "./stateStream";

export class SubscriptionStateStream extends StateStream<SubscriptionState> {
    constructor(
        currentState: () => SubscriptionState | undefined,
        producer: InternalProducer<SubscriptionState>
    ) {
        super(producer, reportReceiveError, currentState);
    }
}
