# cycle-pusher
[![CI status](https://github.com/unhappychoice/cycle-pusher/actions/workflows/test.yml/badge.svg?branch=master)](https://github.com/unhappychoice/cycle-pusher/actions/workflows/test.yml?query=branch%3Amaster)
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

The published `2.0.9` package requires `@cycle/run` 3.x and supports sending and
receiving events as shown in [Usage](#usage). Presence selectors and channel
namespace isolation require [building the current source](#build-from-source),
which targets `@cycle/run` 5.x.

### Types

The type reference below describes the current source. The three presence selectors
and their `Member` type are available in the source build only.

```typescript
const makePusherDriver = (
    app_key: string,
    configuration: Config,
    onSendFailure?: (failure: SendFailure) => void
): Driver<Stream<PayloadInput>, PusherSource>

interface PusherSource {
    select(channelName: string, eventName: string): Stream<any>;
    selectMembers(channelName: string): Stream<Member[]>;
    selectMemberAdded(channelName: string): Stream<Member>;
    selectMemberRemoved(channelName: string): Stream<Member>;
}

interface Member {
    id: string;
    info: any;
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

To send client events with the snippet below, enable client events in your Pusher
app and serve a private-channel authorization endpoint at `/pusher/auth`.

Cycle.js connects `content$` to the logging driver, which subscribes to the
receive stream. The send stream waits for Pusher to confirm the channel
subscription before sending the client event.

```typescript
import {run} from "@cycle/run";
import {makePusherDriver} from "cycle-pusher";

function main(sources) {
    const channelName = "private-channel1";
    const content$ = sources.pusher.select(channelName, "event1");

    const payload$ = sources.pusher
        .select(channelName, "pusher:subscription_succeeded")
        .take(1)
        .mapTo({
            channelName,
            eventName: "client-event1",
            data: {key: "value"}
        });

    return {
        log: content$,
        pusher: payload$
    };
}

const app_key = "YOUR_APP_KEY";
const config = {
    cluster: "YOUR_APP_CLUSTER",
    encrypted: true
};

run(main, {
    log: content$ => {
        content$.addListener({next: content => console.log(content)});
    },
    pusher: makePusherDriver(app_key, config)
});

```

### Send failures

The `onSendFailure` callback and `SendFailure` type are available when you
[build the current source](#build-from-source). The published npm package `2.0.9`
accepts two arguments in `makePusherDriver`.

Pass an optional callback to `makePusherDriver` to receive a `SendFailure` for each failed
send. Each failure contains the outgoing `payload` and a `reason`.

```typescript
const driver = makePusherDriver(app_key, config, ({ payload, reason }) => {
    console.error(`Could not send ${payload.eventName} to ${payload.channelName}: ${reason}`);
});
```

- `channel-not-found` means no channel was registered for the outgoing channel name.
  The driver drops the payload. Calling `select` registers the name for sending.
  Sending can create or reinstate that channel subscription. For client events,
  listen for `pusher:subscription_succeeded` before sending to wait for authorization.
- `trigger-rejected` means Pusher returned `false` from `trigger`.
- `trigger-error` means Pusher threw while preparing or triggering the send. The failure also contains the thrown value as `error`.

The driver continues processing later payloads after a failed send, including when the callback is omitted.

### Presence channels

`selectMembers`, `selectMemberAdded` and `selectMemberRemoved` are unavailable in
npm `2.0.9`. [Build the current source](#build-from-source) to use these selectors.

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

Channel namespace isolation requires [building the current source](#build-from-source).
In npm `2.0.9`, the isolation hooks pass the source and sink through unchanged.

The source supports [`@cycle/isolate`](https://cycle.js.org/api/isolate.html). An isolated component gets
its own channel namespace: the scope is put in front of every channel name it selects or triggers on,
separated by a `.`. Pusher's `private-`, `private-encrypted-` and `presence-` prefixes stay at the front,
so the channel type does not change. If a scope would change the channel type, the selector throws
before subscribing and the isolated sink stream errors before forwarding the affected payload.

```typescript
const chat = isolate(Chat, "room1");

// Inside Chat:
sources.pusher.select("messages", "new");                   // listens on "room1.messages"
sources.pusher.select("presence-members", "pusher:member_added"); // listens on "presence-room1.members"
// A sink payload with channelName "private-messages" triggers on "private-room1.messages"
```

Nested isolation stacks the scopes from the outside in (`outer.inner.messages`). Your channel
authorization endpoint has to accept the scoped names.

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

The [example](./example) links to the local `cycle-pusher` package. After
[building the library](#build-from-source), run these commands from the repository root:

```sh
cd example
npm ci
npm start
```

Open `http://localhost:4444` to view the example. To build the example bundle without starting
the development server, run `npm run build` from `example` after completing the installation steps.

### Tests

With Node.js 24 and dependencies installed via `npm ci`, run `npm test` to build the library,
run the test suite, and print coverage. The suite requires at least 77% line coverage
for the compiled library.

See the [architecture guide](./docs/architecture.md) for an overview of the driver
and where to start reading the source.

### Lint and formatting

After `npm ci`, run `npm run lint` to check the library and example source files.
Run `npm run format:check` to check formatting or `npm run format` to apply it.

### License

see [LICENSE](./LICENSE)

## Author

[@unhappychoice](https://unhappychoice.com)
