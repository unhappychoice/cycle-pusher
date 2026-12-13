import {run} from "@cycle/run";
import {button, div, MainDOMSource, makeDOMDriver, VNode} from "@cycle/dom";
import Stream from "xstream";
import {makePusherDriver, PayloadInput, PusherSource} from "cycle-pusher";

interface Sources {
    DOM: MainDOMSource;
    pusher: PusherSource;
}

interface Sinks {
    DOM: Stream<VNode>;
    pusher: Stream<PayloadInput>;
}

const channelName = "private-channel1";
const eventName = "client-event1";

function main(sources: Sources): Sinks {
    const subscription$ = Stream.merge(
        sources.pusher.selectChannelResets().mapTo({status: "joining"} as const),
        sources.pusher.selectSubscriptionState(channelName)
    );
    const received$ = sources.pusher
        .select(channelName, eventName)
        .map(content => JSON.stringify(content))
        .startWith("Waiting for a message from another client");

    const vdom$ = Stream.combine(sources.pusher.connectionState(), subscription$, received$).map(
        ([state, subscription, content]) =>
            div([
                button(".send", {props: {disabled: subscription.status !== "ready"}}, "Send message"),
                div(".pusher-event", content),
                div(".pusher-connection", {attrs: {role: "status"}}, `Connection: ${state}`),
                div(".pusher-subscription", {attrs: {role: "status"}}, `Subscription: ${subscription.status}`)
            ])
    );

    const payload$ = subscription$
        .map(({status}) =>
            status === "ready" ? sources.DOM.select(".send").events("click") : Stream.never()
        )
        .flatten()
        .mapTo({channelName, eventName, data: {key: "value"}});

    return {DOM: vdom$, pusher: payload$};
}

// Use the key and cluster from the same Pusher Channels app.
const app_key = "YOUR_APP_KEY";
const config = {
    cluster: "YOUR_APP_CLUSTER",
    channelAuthorization: {
        endpoint: "/pusher/auth",
        transport: "ajax" as const
    }
};

run(main, {
    DOM: makeDOMDriver("#main-container"),
    pusher: makePusherDriver(app_key, config)
});
