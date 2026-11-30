import {run} from '@cycle/run';
import {div, DOMSource, makeDOMDriver, VNode} from '@cycle/dom';
import Stream from "xstream";
import {makePusherDriver, PayloadInput, PusherSource} from "cycle-pusher";

interface Sources {
    DOM: DOMSource;
    pusher: PusherSource;
}

interface Sinks {
    DOM: Stream<VNode>;
    pusher: Stream<PayloadInput>;
}

function main(sources: Sources): Sinks {
    const events$ = sources.pusher.select("channel1", "event1")
        .map(content => JSON.stringify(content))
        .map(content => [div(".pusher-event", {}, content)])
        .startWith([]);

    const vdom$ = Stream.combine(sources.pusher.connectionState(), events$)
        .map(([state, events]) => div([
            div(".pusher-connection", {attrs: {role: "status"}}, `Connection: ${state}`),
            ...events
        ]));

    const payload$ = Stream.periodic(1000)
        .mapTo(1)
        .fold((acc, number) => acc + number, 0)
        .map(number => ({
            channelName: "channel1",
            eventName: "client-event1",
            data: number.toString()
        }));

    return {
        DOM: vdom$,
        pusher: payload$
    };
}

// Use the key and cluster from the same Pusher Channels app.
const app_key = "YOUR_APP_KEY";
const config = {
    cluster: "YOUR_APP_CLUSTER",
    encrypted: true
};

run(main, {
    DOM: makeDOMDriver('#main-container'),
    pusher: makePusherDriver(app_key, config)
});
