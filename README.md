# cycle-pusher
[![npm version](https://badge.fury.io/js/cycle-pusher.svg)](https://badge.fury.io/js/cycle-pusher)
[![Libraries.io dependency status for GitHub repo](https://img.shields.io/librariesio/github/unhappychoice/cycle-pusher.svg)](https://libraries.io/github/unhappychoice/cycle-pusher)
![npm bundle size](https://img.shields.io/bundlephobia/min/cycle-pusher.svg)
![npm](https://img.shields.io/npm/dt/cycle-pusher.svg)
![GitHub](https://img.shields.io/github/license/unhappychoice/cycle-pusher.svg)

cycle-pusher is pusher client for [cycle.js](https://cycle.js.org/)

### Types
```typescript
const makePusherDriver = (app_key: string, configuration: Config): Driver<Stream<PayloadInput>, PusherSource>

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

1. In your Pusher Channels app dashboard, open **Settings** and enable **Client Events**.
2. Configure a server-side authorization endpoint for `private-channel1`. The endpoint must
   authenticate the caller, check access to the channel, and return the signed authorization
   response for the POSTed `socket_id` and `channel_name`. Keep the app secret on the server.
   See the [Pusher authorization guide](https://pusher.com/docs/channels/server_api/authorizing-users/).
3. Replace `YOUR_APP_KEY` and `YOUR_APP_CLUSTER` with values from the same Pusher Channels
   app, and set the authorization endpoint below. The relative endpoint assumes
   the page and auth route share an origin. For a separate auth server, use its full URL and
   allow the page's origin via CORS. For header-based authentication, configure
   `channelAuthorization.headers` (for example, with a user access token).

```typescript
import {run} from "@cycle/run";
import {makePusherDriver} from "cycle-pusher";
import type {PusherSource} from "cycle-pusher";
import type Stream from "xstream";

function main(sources: {pusher: PusherSource}) {
    const channelName = "private-channel1";
    const eventName = "client-event1";
    const subscribed$ = sources.pusher.select(channelName, "pusher:subscription_succeeded").take(1);
    const received$ = sources.pusher.select(channelName, eventName);

    return {
        log: received$,
        pusher: subscribed$.mapTo({channelName, eventName, data: {key: "value"}})
    };
}

run(main, {
    log: (received$: Stream<unknown>) => {
        received$.addListener({next: data => console.log(data)});
    },
    pusher: makePusherDriver("YOUR_APP_KEY", {
        cluster: "YOUR_APP_CLUSTER",
        forceTLS: true,
        channelAuthorization: {
            endpoint: "/pusher/auth",
            transport: "ajax"
        }
    })
});
```

Each client sends once after its subscription succeeds. Pusher delivers
[client events](https://pusher.com/docs/channels/using_channels/events/#triggering-client-events)
to the other subscribers on the channel.

To try the bundled example, set the same options in `example/src/index.ts`. From the repository
root, run `npm ci`, `npm run build`, `npm --prefix example ci`, and `npm --prefix example start`.
The dev server serves the example files. Use a separate auth endpoint as described above or
serve the example through an origin that also serves the auth route. Open the example and
wait for **Subscribed**. Open the same URL in a second tab. When that tab subscribes and
sends, the first tab displays `{"key":"value"}`.
With the snippet above, the receiving tab prints the payload in its developer console.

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

see example directory for real usage.

### Lint

After `npm ci`, run `npm run lint` to check the library and example source files.

### License

see [LICENSE](./LICENSE)

## Author

[@unhappychoice](https://unhappychoice.com)
