# API reference

This reference covers the [source build](../README.md#build-from-source). For the
published npm package, see [Usage with npm 2.0.9](../README.md#usage-with-npm-209).

## Driver configuration

`makePusherDriver(app_key, configuration, onSendFailure?)` creates a Cycle.js
driver. Register it under a key in `run` and use that key for both the source
and sink in your application. The driver passes the Pusher app key and
`pusher-js` `Options` to the Pusher client. Supply the `cluster` for the same app.
For private, presence, and private encrypted channels, configure
`channelAuthorization` to use your authorization endpoint. The built-in defaults
are `endpoint: "/pusher/auth"` and `transport: "ajax"`. Set `transport: "jsonp"`
to use JSONP, or supply `customHandler` to handle authorization yourself.
See the [source build example](../README.md#usage-with-the-source-build)
for `forceTLS` and AJAX authorization, and [Encrypted channels](../README.md#encrypted-channels)
for the `nacl` option.

For existing applications using built-in authorization, the source build also
accepts the legacy `authEndpoint`, `authTransport`, `auth.params`, and
`auth.headers` options when `channelAuthorization` is absent. When migrating,
move these settings to `channelAuthorization.endpoint`, `.transport`, `.params`,
and `.headers`, respectively. Supplying `channelAuthorization` uses its own
settings and defaults.

For built-in AJAX and JSONP channel authorization, supply extra request parameters
through `channelAuthorization.params` or `channelAuthorization.paramsProvider`.
The driver supplies `socket_id` and `channel_name` for both transports and
`callback` for JSONP. These keys are reserved in both `params` and `paramsProvider`.
For both transports, the driver also checks decoded query parameter names in
`channelAuthorization.endpoint` or the legacy `authEndpoint`.

If a reserved key is present, the driver emits `pusher:subscription_error` with
type `AuthError` and the message `Reserved channel authorization parameter: <key>`
before sending the request. Remove the key and retry the subscription. For example,
change a JSONP endpoint of `/pusher/auth?tenant=blue&callback=stale` to
`/pusher/auth?tenant=blue`. The driver adds its own callback.

For built-in user authentication, omit `socket_id` from `userAuthentication.params`
and the result of `userAuthentication.paramsProvider`. JSONP also reserves `callback`.
On a collision, Pusher emits `pusher:signin_error` with type `AuthError` and the
message `Reserved user authentication parameter: <key>` without sending a request.

## Connection state

`connectionState()` returns a shared `MemoryStream<ConnectionState>` that emits
the current Pusher connection state and subsequent changes. Isolated sources
share the same stream. See [Connection state](../README.md#connection-state)
for the state values and channel readiness guidance.

`selectChannelResets()` returns a shared `Stream<void>` that emits when the active
transport closes or Pusher enters `connecting` or `disconnected`. It completes
when the driver is disposed.

## Subscription state

`selectSubscriptionState(channelName)` returns a `MemoryStream<SubscriptionState>`.
If Pusher can create the channel, each listener immediately receives the current
snapshot, even if the channel subscribed before the listener started. Selectors
for the same channel share the subscription and its state. Isolated sources apply
the same namespace as `select`.

| Status | When it occurs |
| --- | --- |
| `joining` | The driver is waiting for channel subscription confirmation, including after a connection reset or when a subscription attempt starts. |
| `ready` | Pusher has confirmed the channel subscription. |
| `failed` | The subscription attempt failed. The snapshot carries the original failure value in `cause`. |

If Pusher cannot create the channel (for example, if the name is `#room`), the
stream calls the listener's `error` handler and ends without emitting any snapshot.
If the subscription attempt throws synchronously after channel creation, `next`
receives `joining` followed by `failed`. Use both handlers to report failures.

```typescript
sources.pusher.selectSubscriptionState(channelName).addListener({
    next: state => {
        if (state.status === "failed") {
            console.error("Subscription failed", state.cause);
        }
    },
    error: error => console.error("Could not create channel", error)
});
```

Listening starts the subscription if needed and keeps the channel registered
while the listener is active. A late listener on an active failed channel receives
the failure snapshot. Reconnection or a retry initiated by a new receive selector
can move the state back to `joining`. The channel is released when its last
selector stops and no queued sends or outbound retention hold it. A later
listener then starts with a fresh snapshot. The stream completes when the driver
is disposed.

Use `ready` to enable sending. If the active transport closes, the subscription
snapshot moves to `joining` immediately, even while Pusher still reports
`connected`. Listeners that start during the reconnect delay receive `joining`
until Pusher acknowledges the replacement subscription. See the
[bundled example](../example/src/index.ts) for the send-readiness pattern.

## Receiving events

Listening to a selector starts the channel subscription if needed. Selectors
for the same channel share that subscription.

Each channel has one automatic retry for subscription acknowledgement timeouts.
When a timeout triggers a reconnect, it uses that retry for the initiating
channel and every other active channel already awaiting acknowledgement.
Channels still awaiting authorization retain their retry. A successful
acknowledgement restores the retry for that channel.

If an active channel times out after using its retry, the driver keeps the connection
open and ignores any late acknowledgement for that attempt. This can happen
on the channel's first reported timeout if another channel triggered the
reconnect. To retry on a fresh connection, start listening to a new receive
selector for the affected channel, such as `select(channelName, eventName)`.

| Method | Stream emits |
| --- | --- |
| `select(channelName, eventName)` | Data for the requested event. Presence member events are converted to `{id, info}`. |
| `selectWithMetadata(channelName, eventName)` | `{data, metadata}` with `metadata.user_id` when Pusher supplies it. Encrypted channels emit empty metadata. |
| `selectMembers(channelName)` | The current presence roster as an array of `{id, info}` members, updated as members join or leave. Emits `[]` when Pusher enters `connecting` or `disconnected`. |
| `selectMemberAdded(channelName)` | The `{id, info}` member that joined. |
| `selectMemberRemoved(channelName)` | The `{id, info}` member that left. |

The three member selectors require a channel name beginning with `presence-`.

`selectMembers(channelName)` emits the current roster for an already subscribed
channel, or the first synchronized roster on subscription success.

When the active transport closes, `selectChannelResets()` emits immediately and
the subscription returns to `joining`. Existing roster listeners receive no new
value at that point. During the reconnect delay, a new `selectMembers` listener
also receives the previous roster if the SDK still marks the channel as subscribed.
When Pusher enters `connecting` or `disconnected`, all active roster listeners
receive `[]`, even if the first subscription acknowledgement is still pending.

To hide stale members during the reconnect delay, observe
`selectSubscriptionState(channelName)` alongside the roster and display members
only while the status is `ready`. An empty roster while `ready` is synchronized.

To isolate a component, use `@cycle/isolate` with a string scope. The driver's
`isolateSource(source, scope)` and `isolateSink(sink, scope)` hooks both apply
the [same channel namespace](../README.md#isolation).

### Leaving a channel before acknowledgement

Cleanup starts only after all receive and [`selectSubscriptionState(channelName)`](#subscription-state)
listeners have stopped and no queued sends or [outbound hold](#sending-client-events)
remain. What happens next depends on whether Pusher has sent `pusher:subscribe`.

- **During authorization**, the driver cancels the pending authorization and
  removes the channel immediately. No subscribe frame has been sent, so the
  channel does not count toward the reconnect limit.
- **After sending the subscribe frame**, the driver marks the subscription as
  cancelled but keeps it registered. If the 10-second deadline expires while
  cancelled, the driver emits no `pusher:subscription_error` and keeps the socket
  open. If an acknowledgement arrives while still cancelled, Pusher sends
  `pusher:unsubscribe` and removes the channel, even after the deadline.

If you start a new receive selector before a late acknowledgement arrives,
the order of cancellation and timeout matters.

- **Cancelled before the deadline.** Listening again resumes the pending request
  on the same socket without another subscribe frame. The original deadline
  applies unless it expired while cancelled. In that case, a new 10-second
  deadline starts when you resume.
- **Timed out while active after using the automatic retry.** Cancelling the
  expired attempt leaves it pending. Listening again immediately reconnects
  the shared socket, even if this is the only cancelled channel. Other
  subscriptions are interrupted until Pusher resubscribes.

As soon as **32 cancelled channels** are awaiting acknowledgement on the same
socket, the driver reconnects once to clear them, regardless of their deadlines.
This interrupts other subscriptions on that socket until Pusher resubscribes.
Resumed channels and channels removed after a late acknowledgement no longer
count toward the limit.

## Sending client events

Return a stream of `{channelName, eventName, data}` payloads on the driver's
sink. Listen to a [receive selector](#receiving-events) or
[`selectSubscriptionState(channelName)`](#subscription-state) to register the
target channel. Listening only to `selectSendErrors(channelName)` leaves a new
channel unregistered, so a valid `client-*` send fails with `channel-not-registered`.

The driver queues payloads until the connection and channel subscription are
ready. Use a `client-` event name on an authorized private or presence channel
with Client Events enabled.

An accepted send keeps the channel subscribed after its last listener stops.
Call `releaseOutboundChannel(channelName)` when leaving a room to clear that hold.
On an isolated source, pass the same local channel name you use with `select`.

For example, if you queue an event while the channel is joining and then call
`releaseOutboundChannel`, the driver still attempts the send when the subscription
succeeds. It then unsubscribes if no receive or subscription state listeners
and no queued sends remain. If you queue another event after release, that
event renews the hold only if Pusher accepts the send.

Sends to registered public channels are rejected before queueing and emit a
`public-channel` error through `selectSendErrors(channelName)`.

Listen to `selectSendErrors(channelName)` before sending to avoid missing errors.
The driver queues deferred notifications even when no send-error selector is
active. A listener that joins between batches can receive failures from earlier
sends that are still awaiting notification. If no send-error selector is active
for the channel at delivery time, the driver discards that stream notification.

While at least one send-error selector is active for the channel, a new listener
immediately receives the most recent error delivered to the stream, if any.
The driver clears this replay value when the last send-error selector stops.

Each send error refers to an outgoing payload. Authorization failures and
subscription confirmation timeouts produce `subscription-error` for queued
payloads. Connection failures produce `connection-unavailable` for queued or
attempted sends. With no sends, neither failure emits a send error. Use
[`selectSubscriptionState(channelName)`](#subscription-state) and
[`connectionState()`](#connection-state) to observe failures independently of sends.

The stream also reports overflow of the 1,000-event pending queue shared across channels. See
[Client events](../README.md#client-events) for the error reasons and queue behavior.

The optional `onSendFailure` callback receives the payload and a `reason` of
`invalid-event-name`, `channel-not-found`, `trigger-rejected`, or `trigger-error`.
For `trigger-error`, it also receives the thrown `error`. See
[Send failures](../README.md#send-failures) for the conditions behind each reason.
