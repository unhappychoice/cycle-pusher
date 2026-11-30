import {run} from '@cycle/run';
import {makeDOMDriver} from '@cycle/dom';
import {makePusherDriver} from "cycle-pusher";
import {main} from "./main";

// Use the key and cluster from the same Pusher Channels app.
const app_key = "YOUR_APP_KEY";
const config = {
    cluster: "YOUR_APP_CLUSTER",
    forceTLS: true,
    channelAuthorization: {
        endpoint: "/pusher/auth",
        transport: "ajax" as const
    }
};

run(main, {
    DOM: makeDOMDriver('#main-container'),
    pusher: makePusherDriver(app_key, config)
});
