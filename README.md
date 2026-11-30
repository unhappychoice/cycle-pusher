# cycle-pusher
[![npm version](https://badge.fury.io/js/cycle-pusher.svg)](https://badge.fury.io/js/cycle-pusher)
[![Libraries.io dependency status for GitHub repo](https://img.shields.io/librariesio/github/unhappychoice/cycle-pusher.svg)](https://libraries.io/github/unhappychoice/cycle-pusher)
![npm bundle size](https://img.shields.io/bundlephobia/min/cycle-pusher.svg)
![npm](https://img.shields.io/npm/dt/cycle-pusher.svg)
![GitHub](https://img.shields.io/github/license/unhappychoice/cycle-pusher.svg)

cycle-pusher is pusher client for [cycle.js](https://cycle.js.org/)

### Installation

Install the published npm package and its peer dependencies in your Cycle.js project:

```sh
npm install cycle-pusher@2.0.9 @cycle/run@3 xstream@11
```

The published `2.0.9` package requires `@cycle/run` 3.x. The current source in this
repository targets `@cycle/run` 5.x.

### Types
```typescript
const makePusherDriver = (app_key: string, configuration: Config): Driver<Stream<PayloadInput>, PusherSource>

interface PusherSource {
    select(channelName: string, eventName: string): Stream<any>;
    selectSendErrors(channelName: string): Stream<SendError>;
    selectMembers(channelName: string): Stream<Member[]>;
    selectMemberAdded(channelName: string): Stream<Member>;
    selectMemberRemoved(channelName: string): Stream<Member>;
}

interface Member {
    id: string;
    info: any;
}

interface SendError {
    payload: PayloadInput;
    reason: "channel-not-registered" | "subscription-error" | "connection-unavailable"
        | "trigger-rejected" | "trigger-error";
    cause?: unknown;
}

interface PayloadOutput {
    channelName: string;
    eventName: string;
    data: any;
}

interface PayloadInput {
    channelName: string;
    eventName: string;
    data: any;
}
```

### Usage

Replace `YOUR_APP_KEY` and `YOUR_APP_CLUSTER` with the key and cluster for the same Pusher Channels app. Set those values in `example/src/index.ts` to run the bundled example.

```typescript
function main(sources) {
    const content$ = sources.pusher.select("private-channel1", "event1") // Receive messages

    const payload$ = Stream.of({ // Send messages
        channelName: "private-channel1",
        eventName: "client-event1",
        data: { "key": "value" }
    });

    return {
        pusher: payload$
    };
}

const app_key = "YOUR_APP_KEY";
const config = {
    cluster: "YOUR_APP_CLUSTER",
    encrypted: true
};

run(main, {
    pusher: makePusherDriver(app_key, config)
});

```

### Client events

Register the target private or presence channel with a selector such as `select` before
sending a `client-*` event. The driver queues sends until Pusher confirms the channel
subscription, even if the sink completes first.

Observe failures with `sources.pusher.selectSendErrors("private-channel1")`. The stream
emits `SendError` values with the original `payload`, a `reason`, and a `cause` when
available. Attach a listener before sending to observe every failure.

| Reason | When it occurs |
| --- | --- |
| `channel-not-registered` | The target channel has not been registered. |
| `subscription-error` | The channel subscription failed. Each queued send for that channel emits a failure. |
| `connection-unavailable` | Pusher entered or is in the `unavailable`, `failed`, or `disconnected` state. Each queued send emits a failure. |
| `trigger-rejected` | Pusher returned `false` when the driver attempted the send. |
| `trigger-error` | Pusher threw while attempting the send. |

Failed sends are removed from the queue. Sends added while the queue is draining,
including synchronous retries from an error listener, are processed in a later
batch after the earlier sends. An accepted trigger indicates local transport
acceptance. The driver has no delivery acknowledgement from the server.
Failures that occur during an error notification are reported on a later turn,
including when a synchronous retry fails before reaching Pusher's trigger.

### Presence channels

`selectMembers`, `selectMemberAdded` and `selectMemberRemoved` observe the members of a
[presence channel](https://pusher.com/docs/channels/using_channels/presence-channels/).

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

Subscribing to a presence channel requires an authorization endpoint (see `channelAuthorization` in the pusher options).

### Isolation

The source supports [`@cycle/isolate`](https://cycle.js.org/api/isolate.html). An isolated component gets
its own channel namespace: the scope is put in front of every channel name it selects or triggers on,
separated by a `.`. Pusher's `private-`, `private-encrypted-` and `presence-` prefixes stay at the front,
so the channel type does not change.

```typescript
const chat = isolate(Chat, "room1");

// Inside Chat:
sources.pusher.select("messages", "new");                   // listens on "room1.messages"
sources.pusher.select("presence-members", "pusher:member_added"); // listens on "presence-room1.members"
// A sink payload with channelName "private-messages" triggers on "private-room1.messages"
```

Nested isolation stacks the scopes from the outside in (`outer.inner.messages`). Your channel
authorization endpoint has to accept the scoped names.

### Run the bundled example

The [example](./example) links to the local `cycle-pusher` package. From the repository root,
install dependencies and build the library to generate `dist/index.js` before starting the example.

```sh
npm ci
npm run build
cd example
npm ci
npm start
```

Open `http://localhost:4444` to view the example. To build the example bundle without starting
the development server, run `npm run build` from `example` after completing the installation steps.

### Lint

After `npm ci`, run `npm run lint` to check the library and example source files.

### License

see [LICENSE](./LICENSE)

## Author

[@unhappychoice](https://unhappychoice.com)
