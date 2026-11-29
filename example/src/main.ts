import {div, DOMSource, VNode} from '@cycle/dom';
import Stream from "xstream";
import {PayloadInput, PusherSource} from "cycle-pusher";

interface Sources {
    DOM: DOMSource;
    pusher: PusherSource;
}

interface Sinks {
    DOM: Stream<VNode>;
    pusher: Stream<PayloadInput>;
}

export function main(sources: Sources): Sinks {
    const channelName = "private-channel1";
    const eventName = "client-event1";
    const subscribed$ = sources.pusher.select(channelName, "pusher:subscription_succeeded").take(1);
    const received$ = sources.pusher.select(channelName, eventName);

    return {
        DOM: Stream.merge(
            subscribed$.mapTo(div("Subscribed. Waiting for a message from another client…")),
            received$.map(content => div(".pusher-event", {}, JSON.stringify(content)))
        ).startWith(div("Subscribing…")),
        pusher: subscribed$.mapTo({channelName, eventName, data: {key: "value"}})
    };
}
