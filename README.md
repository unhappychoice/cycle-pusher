# cycle-pusher
[![CI status](https://github.com/unhappychoice/cycle-pusher/actions/workflows/test.yml/badge.svg?branch=master)](https://github.com/unhappychoice/cycle-pusher/actions/workflows/test.yml?query=branch%3Amaster)
[![npm version](https://badge.fury.io/js/cycle-pusher.svg)](https://badge.fury.io/js/cycle-pusher)
[![Libraries.io dependency status for GitHub repo](https://img.shields.io/librariesio/github/unhappychoice/cycle-pusher.svg)](https://libraries.io/github/unhappychoice/cycle-pusher)
![npm bundle size](https://img.shields.io/bundlephobia/min/cycle-pusher.svg)
![npm](https://img.shields.io/npm/dt/cycle-pusher.svg)
![GitHub](https://img.shields.io/github/license/unhappychoice/cycle-pusher.svg)

cycle-pusher is pusher client for [cycle.js](https://cycle.js.org/)

The [bundled example](#run-the-bundled-example) displays the connection state,
subscription status, and last received client event. **Send message** is enabled
only when the subscription is ready. This screenshot uses a mocked Pusher connection.

![The bundled example shows an enabled Send message button, the received payload {"key":"value"}, Connection: connected, and Subscription: ready.](./docs/images/client-event-example.png)

### Features

- Receive Pusher Channels events in Cycle.js source streams and send client events from a sink stream.
- With the [source build](#build-from-source), select events by name and observe [presence rosters and membership changes](#presence-channels).
- Use the source build to [isolate channel names by component](#isolation) and [handle send failures](#send-failures).

### Installation

Install the published npm package and its peer dependencies in your Cycle.js project:

```sh
npm install cycle-pusher@2.0.9 @cycle/run@3 xstream@11
```

The published `2.0.9` package requires `@cycle/run` 3.x and uses `pusher-js` 4.x.
See [Usage with npm 2.0.9](#usage-with-npm-209) for the selector limitations in
that release. Event-name filtering, presence selectors, and channel
namespace isolation require [building the current source](#build-from-source),
which targets `@cycle/run` 5.x.

### Quick start

After installing from npm, add this to your browser app's entry point. Replace
the placeholders with the key and cluster from your Pusher Channels app.

```javascript
import {run} from "@cycle/run";
import {makePusherDriver} from "cycle-pusher";
import Stream from "xstream";

run(({pusher}) => {
    pusher.select("quick-start", "hello").addListener({
        next: data => console.log("Received", data)
    });
    return {pusher: Stream.never()};
}, {
    pusher: makePusherDriver("YOUR_APP_KEY", {
        cluster: "YOUR_APP_CLUSTER",
        encrypted: true
    })
});
```

Open the app in your browser. Once the `quick-start` subscription appears in
the Pusher Debug Console, use the
[Event Creator](https://pusher.com/docs/channels/getting_started/debugging/#sending-test-events-using-the-event-creator)
in the same Pusher app to publish `hello` on `quick-start` with
`{"message":"Hello!"}` as the data. The browser console logs the received
payload. This example uses a public channel, which requires no authorization endpoint.
See [Usage with npm 2.0.9](#usage-with-npm-209) for this release's selector behavior.

### Types

See the [API reference](./docs/api-reference.md) for driver configuration,
selector behavior, and outgoing events.

The type reference below describes the current source. The connection and subscription state streams,
presence and metadata selectors, `selectSendErrors`, `onSendFailure`, and their
associated types are available in the source build only.

```typescript
import type {Driver} from "@cycle/run";
import type {Options} from "pusher-js";
import type {default as Stream, MemoryStream} from "xstream";

export declare const makePusherDriver: (
    app_key: string,
    configuration: Options,
    onSendFailure?: (failure: SendFailure) => void
) => Driver<Stream<PayloadInput>, PusherSource>;

export interface PusherSource {
    connectionState(): MemoryStream<ConnectionState>;
    /** Emits when the active transport closes or the connection resets its channel subscriptions. */
    selectChannelResets(): Stream<void>;
    selectSubscriptionState(channelName: string): MemoryStream<SubscriptionState>;
    select(channelName: string, eventName: string): Stream<any>;
    selectWithMetadata(channelName: string, eventName: string): Stream<EventWithMetadata>;
    selectSendErrors(channelName: string): Stream<SendError>;
    selectMembers(channelName: string): Stream<Member[]>;
    selectMemberAdded(channelName: string): Stream<Member>;
    selectMemberRemoved(channelName: string): Stream<Member>;
    releaseOutboundChannel(channelName: string): void;
    isolateSink(sink: Stream<PayloadInput>, scope: string): Stream<PayloadInput>;
    isolateSource(source: PusherSource, scope: string): PusherSource;
}

export type ConnectionState =
    "initialized" | "connecting" | "connected" | "unavailable" | "failed" | "disconnected";

export type SubscriptionState =
    | {readonly status: "joining"}
    | {readonly status: "ready"}
    | {readonly status: "failed"; readonly cause: unknown};

export interface EventWithMetadata {
    data: any;
    metadata: {user_id?: string};
}

export interface Member {
    id: string;
    info: any;
}

export interface SendError {
    payload: PayloadInput;
    reason:
        | "channel-not-registered"
        | "public-channel"
        | "connection-unavailable"
        | "subscription-error"
        | "queue-overflow"
        | "trigger-rejected"
        | "trigger-error";
    cause?: unknown;
}

export interface PayloadOutput {
    channelName: string;
    eventName: string;
    data: any;
}

export interface PayloadInput {
    channelName: string;
    /** Outgoing event names must start with `client-`. */
    eventName: string;
    data: any;
}

export type SendFailure =
    | {payload: Omit<PayloadInput, "eventName"> & {eventName?: unknown}; reason: "invalid-event-name"}
    | {payload: PayloadInput; reason: "channel-not-found" | "trigger-rejected"}
    | {payload: PayloadInput; reason: "trigger-error"; error: unknown};
```

### Usage

1. Enable **Client Events** in your Pusher Channels app settings. Client events use the
   `client-` prefix and are delivered to other subscribers on the channel.
   [Pusher client event requirements](https://pusher.com/docs/channels/using_channels/events/#triggering-client-events)
2. Provide a server-side authorization endpoint. The examples POST `socket_id` and
   `channel_name` to `/pusher/auth`. Authenticate the requester, check their access to
   `private-channel1`, and return the signed authorization JSON using the Pusher server
   SDK and your app secret. Keep the secret on the server. Set the endpoint to your
   authorization server's URL and configure CORS there if it runs on a different origin.
   [Pusher channel authorization](https://pusher.com/docs/channels/server_api/authorizing-users/)
3. Set the app key and cluster for the same Pusher Channels app in both clients.

#### Usage with npm 2.0.9

In npm `2.0.9`, `select(channelName, eventName)` relabels every event on the
channel with the requested event name. A selector for
`pusher:subscription_succeeded` can therefore emit when Pusher reports
`pusher:subscription_error` after authorization fails. It cannot reliably
signal that the channel is ready to send client events.

Use the [source build example](#usage-with-the-source-build) to enable
**Send message** only after a successful subscription. Its subscription state
selector keeps the button disabled if authorization fails.

For projects using npm `2.0.9`, the published package's `Config` type uses
`encrypted` to enable TLS and `authEndpoint` for channel authorization over AJAX.

```typescript
const config = {
    cluster: "YOUR_APP_CLUSTER",
    encrypted: true,
    authEndpoint: "/pusher/auth"
};
```

#### Usage with the source build

[Build and install the current source into your Cycle.js project](#build-from-source).
You can also [run the bundled example](#run-the-bundled-example) with the same
Pusher app and authorization endpoint.

Add `<button id="send" disabled>Send message</button>` to the page and run this code.

```typescript
import {run} from "@cycle/run";
import {makePusherDriver, type PusherSource} from "cycle-pusher";
import Stream from "xstream";
import fromEvent from "xstream/extra/fromEvent";

const channelName = "private-channel1";
const eventName = "client-event1";
const sendButton = document.querySelector<HTMLButtonElement>("#send")!;

function main(sources: {pusher: PusherSource}) {
    sources.pusher.select(channelName, eventName)
        .addListener({next: data => console.log("Received", data)});

    const sendReady$ = Stream.merge(
        sources.pusher.selectChannelResets().mapTo(false),
        sources.pusher.selectSubscriptionState(channelName).map(({status}) => status === "ready")
    );

    const payload$ = sendReady$
        .map(ready => {
            sendButton.disabled = !ready;
            return ready ? fromEvent(sendButton, "click") : Stream.never();
        })
        .flatten()
        .mapTo({channelName, eventName, data: {key: "value"}});

    return {pusher: payload$};
}

const app_key = "YOUR_APP_KEY";
const config = {
    cluster: "YOUR_APP_CLUSTER",
    forceTLS: true,
    channelAuthorization: {endpoint: "/pusher/auth", transport: "ajax"} as const
};

run(main, {
    pusher: makePusherDriver(app_key, config)
});
```

Open the page in two tabs with access to the channel. Wait for **Send message**
to become enabled in both tabs, then click it in one tab. If the active transport
closes or the connection resets its subscriptions, the button disables immediately
and clicks are ignored until the channel subscribes successfully again.
The other tab displays `{"key":"value"}` in the bundled example, or logs the payload
to the console with the snippet above. The sending connection does not receive its own event.

### Connection state

`sources.pusher.connectionState()` emits the current
[Pusher connection state](https://pusher.com/docs/channels/using_channels/connection/#connection-states)
as soon as you subscribe, then emits the current state on each transition.
Listeners, including those in isolated components, share the same stream and receive the latest state on subscription.
Pusher uses `connecting` for connection attempts, including reconnection attempts.
The stream completes when Cycle.js disposes the driver.

Individual channel subscriptions can still be pending when the client reaches `connected`.
Use [`selectSubscriptionState(channelName)`](./docs/api-reference.md#subscription-state)
to observe a channel's current subscription state and subsequent changes.

### Client events

Start listening to the target private or presence channel with a selector such as
`select` before sending a `client-*` event. The driver queues sends until Pusher confirms the channel
subscription, even if the sink completes first.
Once the channel is subscribed, new events can be sent. The queue copies the channel
name, event name, and data reference when the sink emits. Keep referenced data unchanged
until the event is sent.

While connected, all sends waiting for confirmation on the same channel share
a 20-second deadline, including time spent on channel authorization. Later sends
do not extend it. If the transport closes, the driver cancels the timer and
starts a fresh 20-second timer for each waiting channel when the replacement
connection is established.

Each driver instance can hold up to 1,000 pending sends across all channels.
Queued sends survive transport closure and continue to count toward this limit
while Pusher is `connecting`. At capacity, the driver drops the incoming event
and reports `queue-overflow` on the target channel's send-error stream.
Accepted events stay in FIFO order within each channel.

Observe failures with `sources.pusher.selectSendErrors("private-channel1")`. The stream
emits `SendError` values with the outgoing `payload`, a `reason`, and a `cause` when
available. Attach a listener before sending to observe the failures listed below.
Invalid event names are reported through the optional `onSendFailure` callback.

| Reason | When it occurs |
| --- | --- |
| `channel-not-registered` | The target channel has not been registered. |
| `public-channel` | The target is a registered public channel. The driver rejects the send before queueing it. |
| `subscription-error` | The channel subscription failed or confirmation did not arrive before the queued sends timed out. |
| `queue-overflow` | The driver already holds 1,000 pending sends across all channels. |
| `connection-unavailable` | Pusher entered or is in the `unavailable`, `failed`, or `disconnected` state. |
| `trigger-rejected` | Pusher returned `false` when the driver attempted the send. |
| `trigger-error` | Pusher threw while attempting the send. |

The driver attempts up to 100 queued sends per event-loop turn across all channels.
Ready channels without a backlog can still send immediately.
Sends added during a drain are processed in a later batch after earlier sends.

When Pusher enters `unavailable`, `failed`, or `disconnected`, the driver fails
all queued sends with `connection-unavailable`. A subscription failure or timeout
fails only the queued sends on that channel. In both cases, the driver immediately
frees the slots used by the failed sends, even if it cannot retain every failure
notification.

If a send fails during another send-error notification, the driver defers its
stream notification and any corresponding callback to a later turn.

Failed queued sends and errors raised during notification share one FIFO queue
of up to 1,000 errors per driver across all channels. The driver delivers up to
100 queued notifications per turn. When the queue fills, the driver keeps the
oldest notifications and silently drops new ones, including any corresponding
callbacks. Disposing the driver discards all remaining notifications.

An accepted trigger indicates local transport acceptance. The driver has no
delivery acknowledgement from the server.

### Send failures

The `onSendFailure` callback and `SendFailure` type are available when you
[build the current source](#build-from-source). The published npm package `2.0.9`
accepts two arguments in `makePusherDriver`.

Pass an optional callback to `makePusherDriver` to receive a `SendFailure` for an
invalid event name, a missing channel, or a failed trigger, including triggers
attempted after subscription succeeds. Each failure contains the outgoing
`payload` and a `reason`.

`selectSendErrors(channelName)` reports subscription and connection failures
only when they affect an outgoing payload. If your app waits for readiness
before sending, use `selectSubscriptionState(channelName)` to detect a failed
subscription and `connectionState()` to track connection failures.

```typescript
const driver = makePusherDriver(app_key, config, ({ payload, reason }) => {
    console.error(`Could not send to ${payload.channelName}: ${reason}`, payload.eventName);
});
```

- `invalid-event-name` means the event name is missing, is not a string, or does not start
  with `client-` (for example, `client-message` is valid). The driver drops the payload
  before looking up the channel. The failure is reported synchronously unless another send failure
  is already being reported, in which case the notification is deferred.
- `channel-not-found` means no channel was registered for the outgoing channel name.
  The driver drops the payload. Start listening to a receive selector to register the channel before sending.
- `trigger-rejected` means Pusher returned `false` from `trigger`.
- `trigger-error` means Pusher threw from `trigger`. The failure also contains the thrown value as `error`.

The driver continues processing later payloads after a failed send, including when the callback is omitted.
If `onSendFailure` throws synchronously, the driver reports the thrown value via `console.error`
and continues processing later payloads.

### Release outbound channels

In the source build, an accepted send keeps the channel subscribed after the
last listener stops. Call `sources.pusher.releaseOutboundChannel(channelName)`
when leaving a room to clear that hold. Events already in the queue can still
be sent, but they no longer keep the channel subscribed after sending.
The driver unsubscribes once the queue is empty and the last receive and
subscription state listeners have stopped, unless a send submitted after
release renews the hold.
On an isolated source, pass the same local channel name you use with `select`.

### Presence channels

`selectMembers`, `selectMemberAdded` and `selectMemberRemoved` are unavailable in
npm `2.0.9`. [Build the current source](#build-from-source) to use these selectors.

`selectMembers`, `selectMemberAdded` and `selectMemberRemoved` observe the members of a
[presence channel](https://pusher.com/docs/channels/using_channels/presence-channels/).

`selectMembers` emits an empty array when Pusher resets its channels and publishes the
synchronized roster once the channel resubscribes.

```typescript
function main(sources) {
    // Current members; emits on subscription and whenever a member joins or leaves
    const members$ = sources.pusher.selectMembers("presence-room");

    // Individual membership changes
    const joined$ = sources.pusher.selectMemberAdded("presence-room");
    const left$ = sources.pusher.selectMemberRemoved("presence-room");

    // ...
}
```

For `presence-room`, configure `channelAuthorization` as in the
[source build example](#usage-with-the-source-build). After checking access,
use the Pusher server SDK to sign the authorization with the member's
`user_id` (a string or number). If you need [sender IDs on presence client events](#sender-ids-on-presence-client-events),
sign zero as the string `"0"` because `pusher-js` 8.6.0 omits numeric `0` from
sender metadata. Return both `auth` and the exact JSON string used as
`channel_data` in the signature. For example:

```json
{"auth":"YOUR_APP_KEY:SIGNATURE","channel_data":"{\"user_id\":\"alice\"}"}
```

Configuring `userAuthentication` alone does not start sign-in. The driver
creates the Pusher client internally and neither calls nor exposes `signin()`.
An `auth`-only presence response therefore fails immediately.

In the source build, private and presence channel authorization times out after
10 seconds and emits `pusher:subscription_error`.
The built-in AJAX authorizer aborts an expired request that is still in flight.

While the failed subscription is active, another `selectSubscriptionState(channelName)`
listener receives the current `failed` snapshot without retrying authorization.
After fixing the endpoint, start listening to a fresh receive selector for the
same channel to retry on the existing connection. For example, to retry
`presence-room` and receive `message` events, run this in your retry handler:

```typescript
sources.pusher.select("presence-room", "message")
    .addListener({next: data => console.log("Received", data)});
```

Calling `select` alone only creates the stream. See the
[authorization troubleshooting and retry steps](./docs/troubleshooting.md#a-private-or-presence-channel-fails-to-subscribe).

Once Pusher sends the subscription request, the server has 10 seconds to
acknowledge it. If the subscription is still active when the deadline expires,
the driver emits `pusher:subscription_error` with type `SubscriptionError`.
If the channel still has an automatic retry available, the driver reconnects
and Pusher resubscribes to registered channels.
This uses the one automatic retry for **every active channel already waiting
for acknowledgement**. Channels still awaiting authorization keep their retry.

For example, if A and B are waiting and A times out, both retry together.
If B then times out on the new connection, the driver keeps the connection
open and ignores B's late acknowledgement, even though this is B's first
reported timeout. To retry, start listening to a new
[receive selector](./docs/api-reference.md#receiving-events) for B. This opens
a fresh connection. A successful acknowledgement restores the channel's
automatic retry.

If the subscription is [still cancelled at the deadline](./docs/api-reference.md#leaving-a-channel-before-acknowledgement),
the timeout itself emits no error and leaves the socket open. The driver
reconnects the shared socket if 32 cancelled channels are awaiting acknowledgement.

### Sender IDs on presence client events

Use `selectWithMetadata` in the source build to receive the payload and Pusher's
[sender ID from channel authorization](https://pusher.com/docs/channels/using_channels/events/#user_id-in-client-events).

```typescript
const typing$ = sources.pusher.selectWithMetadata("presence-room", "client-typing");
const senderIds$ = typing$.map(({metadata}) => metadata.user_id);
```

Each event emits `{data, metadata}`. The metadata contains only the optional
`user_id`, which matches the sender's `id` in `selectMembers`. Events without a
sender ID emit an empty metadata object. The selector uses the same channel
scoping rules as `select`.

Both numeric `0` and string `"0"` appear as `id: "0"` in the roster.
For numeric `0`, `pusher-js` 8.6.0 drops the sender ID before the driver
receives the event, so `metadata` is `{}`. Sign `user_id` as `"0"` to receive
`metadata.user_id` matching the roster ID.

### Encrypted channels

The encrypted channel configuration below requires [building the current source](#build-from-source).

Install `tweetnacl` in your application (`npm install tweetnacl`) and pass it as `nacl` to
`makePusherDriver`. The driver uses the default `pusher-js` entry point, which requires this
option to subscribe to `private-encrypted-` channels.

```typescript
import {makePusherDriver} from "cycle-pusher";
import * as nacl from "tweetnacl";

const pusher = makePusherDriver("YOUR_APP_KEY", {
    cluster: "YOUR_APP_CLUSTER",
    nacl,
    channelAuthorization: {
        endpoint: "/pusher/auth",
        transport: "ajax"
    }
});
```

Register `pusher` as the driver in `run`, then receive server-published events with
`sources.pusher.select("private-encrypted-messages", "new")`. The authorization endpoint must
check access to the requested channel and return both `auth` and `shared_secret` using an
encryption-enabled Pusher server SDK. See [Pusher's encrypted channel setup](https://pusher.com/docs/channels/using_channels/encrypted-channels/).
Encrypted channels receive server-published events and reject client-event sends.
The driver reports these rejected sends to the optional [`onSendFailure` callback](#send-failures)
with reason `trigger-error`.

In the source build, encrypted events that need a replacement key share one authorization
request per channel and connection. The driver queues up to 256 events, dropping new events
that need a refresh while the queue is full. It retries queued events in arrival order,
up to 32 at a time, yielding to the event loop between batches. Events that need another
key during delivery wait for the next request. Closing the connection, replacing the channel,
or disposing the driver discards pending retries.

### Isolation

Channel namespace isolation requires [building the current source](#build-from-source).
In npm `2.0.9`, the isolation hooks pass the source and sink through unchanged.

The source supports [`@cycle/isolate`](https://cycle.js.org/api/isolate.html). An isolated component gets
its own channel namespace. The scope is put in front of every channel name it selects or passes to the sink,
separated by a `.`. Pusher's `private-`, `private-encrypted-` and `presence-` prefixes stay at the front,
as do the full [cache channel prefixes](https://pusher.com/docs/channels/using_channels/cache-channels/).
If a scope would change the channel type, the selector throws before subscribing and the isolated sink
stream errors before forwarding the affected payload. For example, scope `cache-room1` is rejected
for `location` and `private-location` because it would enable caching.

```typescript
const chat = isolate(Chat, "room1");

// Inside Chat:
sources.pusher.select("messages", "new");                   // listens on "room1.messages"
sources.pusher.select("private-encrypted-messages", "new"); // listens on "private-encrypted-room1.messages"
sources.pusher.select("presence-members", "pusher:member_added"); // listens on "presence-room1.members"
// A sink payload with channelName "private-messages" triggers on "private-room1.messages"
```

Nested isolation stacks the scopes from the outside in (`outer.inner.messages`). Scope names
must be strings without dots. A scope such as `team.chat` throws when applied to a source or sink.
Use nested scopes `team` and `chat` to produce `team.chat.messages`.

Base channel names passed to isolated selectors, sinks, and `releaseOutboundChannel`
must also be free of dots.
For example, under `team`, selecting `private-chat.messages` throws before subscribing,
and sending to it errors the isolated sink before the payload is forwarded. To use
the physical channel `private-team.chat.messages`, authorize that exact name at
the endpoint and use `private-messages` under nested scopes `team` and `chat`.
Unscoped selectors and sinks can still use dotted physical channel names.

Server publishers must publish to the scoped name that subscribers use. For scope `room1`,
the cache channel names are:

| Channel name inside the component | Scoped channel name |
| --- | --- |
| `cache-location` | `cache-room1.location` |
| `private-cache-location` | `private-cache-room1.location` |
| `private-encrypted-cache-location` | `private-encrypted-cache-room1.location` |
| `presence-cache-location` | `presence-cache-room1.location` |

Your channel authorization endpoint must authorize the scoped channel name, such as
`private-cache-room1.location` or
`private-encrypted-room1.messages`. With encryption and authorization configured, an isolated
component can receive events on this channel. Scoping a sink payload only rewrites its channel
name. Pusher rejects client-event sends on encrypted channels even after a successful subscription.

### Build from source

From the repository root, use Node.js 24 to install dependencies and build the library:

```sh
npm ci
npm run build
```

The build generates `dist/index.js` and `dist/index.d.ts`. To use the build in another
project, run `npm install /path/to/cycle-pusher @cycle/run@5 xstream@11` from that project,
replacing `/path/to/cycle-pusher` with the path to the built checkout.

### Run the bundled example

The [getting-started guide](./docs/getting-started.md) walks through sending and
receiving a client event in the [bundled example](./example). The example links
to the local `cycle-pusher` package. Follow the Pusher setup in [Usage](#usage) and
update the app key, cluster, and authorization endpoint in `example/src/index.ts`.
See [FAQ and troubleshooting](./docs/troubleshooting.md) for help with channel
subscriptions and presence rosters.

After [building the library](#build-from-source), run these commands from the
repository root:

```sh
cd example
npm ci
npm start
```

Open `http://127.0.0.1:4444` to view the example. To build the example bundle without starting
the development server, run `npm run build` from `example` after completing the installation steps.

### Tests

From the repository root, use Node.js 24 to install both sets of dependencies and run the full suite:

```sh
npm ci
npm --prefix example ci
npm run test:all
```

`npm run test:all` builds the library, runs its tests with coverage, and runs the
bundled example tests. Run `npm test` for the library suite alone. It requires
100% line coverage for the compiled library.

See the [architecture guide](./docs/architecture.md) for an overview of the driver
and where to start reading the source.

### Lint and formatting

After `npm ci`, run `npm run lint` to check the library, example, tests, and VitePress configuration.
Run `npm run format:check` to check formatting or `npm run format` to apply it.

### License

see [LICENSE](./LICENSE)

## Author

[@unhappychoice](https://unhappychoice.com)
