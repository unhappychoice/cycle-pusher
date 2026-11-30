# cycle-pusher
[![npm version](https://badge.fury.io/js/cycle-pusher.svg)](https://badge.fury.io/js/cycle-pusher)
[![Libraries.io dependency status for GitHub repo](https://img.shields.io/librariesio/github/unhappychoice/cycle-pusher.svg)](https://libraries.io/github/unhappychoice/cycle-pusher)
![npm bundle size](https://img.shields.io/bundlephobia/min/cycle-pusher.svg)
![npm](https://img.shields.io/npm/dt/cycle-pusher.svg)
![GitHub](https://img.shields.io/github/license/unhappychoice/cycle-pusher.svg)

cycle-pusher is pusher client for [cycle.js](https://cycle.js.org/)

### Types
```typescript
const makePusherDriver = (app_key: string, configuration: Options): Driver<Stream<PayloadInput>, PusherSource>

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

Add `<button id="send" disabled>Send message</button>` to the page and run this code.

```typescript
import {run} from "@cycle/run";
import {makePusherDriver, PusherSource} from "cycle-pusher";
import fromEvent from "xstream/extra/fromEvent";

const channelName = "private-channel1";
const eventName = "client-event1";
const sendButton = document.querySelector<HTMLButtonElement>("#send")!;

function main(sources: {pusher: PusherSource}) {
    sources.pusher.select(channelName, eventName)
        .addListener({next: data => console.log("Received", data)});

    const payload$ = sources.pusher.select(channelName, "pusher:subscription_succeeded")
        .take(1)
        .map(() => {
            sendButton.disabled = false;
            return fromEvent(sendButton, "click");
        })
        .flatten()
        .mapTo({channelName, eventName, data: {key: "value"}});

    return {pusher: payload$};
}

run(main, {
    pusher: makePusherDriver("YOUR_APP_KEY", {
        cluster: "YOUR_APP_CLUSTER",
        channelAuthorization: {endpoint: "/pusher/auth", transport: "ajax"}
    })
});
```

For the bundled example, run `npm ci && npm run build` at the repository root,
then run `npm ci && npm start` in `example` after updating the app key, cluster,
and authorization endpoint in `example/src/index.ts`. Open
`http://localhost:4444` in two tabs with access to the channel.

Wait for **Send message** to become enabled in both tabs, then click it in one tab.
The other tab displays `{"key":"value"}` in the bundled example, or logs the payload
to the console with the snippet above. The sending connection does not receive its own event.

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
