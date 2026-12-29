# Getting started

Send and receive a Pusher Channels client event in the bundled Cycle.js example.
You need Node.js 24, npm, and a Pusher Channels app with Client Events enabled.
Follow the [Pusher setup](../README.md#usage) to provide a server-side endpoint
that authorizes access to `private-channel1`.

## Build and run the example

From the repository root, install the locked dependencies and build the driver
before installing the example. The example imports the build from this checkout.

```sh
npm ci
npm run build
npm --prefix example ci
```

In [`example/src/index.ts`](https://github.com/unhappychoice/cycle-pusher/blob/master/example/src/index.ts), replace `YOUR_APP_KEY`
and `YOUR_APP_CLUSTER` with the values from your app's **App Keys** tab.

The development server serves files from `example/` and the generated bundle
on `127.0.0.1`. It has no authorization handler, so leaving `/pusher/auth` in
place sends the authorization request to the development server. Set
`channelAuthorization.endpoint` to the full URL of your authorization server's
endpoint, such as `http://127.0.0.1:3000/pusher/auth`. Keep the Pusher app
secret on that server, outside `example/`.

Start the development server from the repository root:

```sh
npm --prefix example start
```

The default URL is `http://127.0.0.1:4444`. If that port is busy, run
`npm --prefix example start -- 4445` to use port 4445. For a cross-origin
endpoint, configure CORS on the authorization server to allow POST requests
from the exact origin printed by the development server, including the port.

## Send and receive a test event

1. Open the URL printed by the development server in two tabs with access
   to `private-channel1`.
2. Wait for both tabs to show `Subscription: ready`. This enables **Send message**.
3. Click **Send message** in one tab. The other tab displays `{"key":"value"}`.

The example calls `sources.pusher.select("private-channel1", "client-event1")`
and displays the received data on the page.

If **Send message** stays disabled, check the subscription status in that tab.

- `Subscription: joining` means the tab is waiting for channel confirmation,
  even if it already shows `Connection: connected`. Look for the subscription
  to `private-channel1` in the **Debug Console** for the same Pusher Channels app.
- `Subscription: failed` means the subscription attempt failed. Inspect the
  authorization request in the browser's Network panel and follow the
  [subscription troubleshooting steps](./troubleshooting.md#a-private-or-presence-channel-fails-to-subscribe).
