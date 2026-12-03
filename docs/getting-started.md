# Getting started

Receive a Pusher Channels event in the bundled Cycle.js example. You need
Node.js 24, npm, and the app key and cluster from the same Pusher Channels app.

## Build and run the example

From the repository root, install the locked dependencies and build the driver
before installing the example. The example imports the build from this checkout.

```sh
npm ci
npm run build
npm --prefix example ci
```

In [`example/src/index.ts`](../example/src/index.ts), replace `YOUR_APP_KEY`
and `YOUR_APP_CLUSTER` with the values from your app's **App Keys** tab.
Start the development server from the repository root:

```sh
npm --prefix example start
```

## Receive a test event

1. Open the **Debug Console** for the same app in the Pusher Channels dashboard.
   Then open the URL printed by the development server and wait for the
   browser's subscription to `channel1` to appear in the Debug Console.
2. In the [Event Creator](https://pusher.com/docs/channels/getting_started/debugging/#sending-test-events-using-the-event-creator),
   send `event1` to `channel1` with the JSON data `{"message":"Hello from Pusher"}`.
3. Check the example page for `{"message":"Hello from Pusher"}`.

The example calls `sources.pusher.select("channel1", "event1")` and maps the
received data to a DOM element. The page displays an event once it arrives.
If the subscription is missing, check that the app key and cluster match the
dashboard app. If the subscription is present, check both names in the Event
Creator and send the event again while the page is open.
