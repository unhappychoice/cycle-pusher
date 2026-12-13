# API reference

This reference covers the [source build](../README.md#build-from-source). For the
published npm package, see [Usage with npm 2.0.9](../README.md#usage-with-npm-209).

## Driver configuration

`makePusherDriver(app_key, configuration, onSendFailure?)` creates a Cycle.js
driver. Register it under a key in `run` and use that key for both the source
and sink in your application. The driver passes the Pusher app key and
`pusher-js` `Options` to the Pusher client. Supply the `cluster` for the same app.
For private and presence channels, set `channelAuthorization` to use your
authorization endpoint. See the [source build example](../README.md#usage-with-the-source-build)
for `forceTLS` and AJAX authorization, and [Encrypted channels](../README.md#encrypted-channels)
for the `nacl` option.

For built-in AJAX and JSONP channel authorization, supply extra request parameters
through `channelAuthorization.params` or `channelAuthorization.paramsProvider`.
The driver supplies `socket_id` and `channel_name` for both transports and
`callback` for JSONP. If either option includes a reserved key for the selected
transport, the driver emits `pusher:subscription_error` with type `AuthError` and
the message `Reserved channel authorization parameter: <key>` before sending
the request. Remove the reserved key from the options and retry the subscription.

## Connection state

`connectionState()` returns a shared `MemoryStream<ConnectionState>` that emits
the current Pusher connection state and subsequent changes. Isolated sources
share the same stream. See [Connection state](../README.md#connection-state)
for the state values and channel readiness guidance.

`selectChannelResets()` returns a shared `Stream<void>` that emits when the active
transport closes or Pusher enters `connecting` or `disconnected`. It completes
when the driver is disposed.
If your UI tracks whether a channel is ready to send, start with sending
disabled, clear readiness on each reset, and restore it on that channel's
next `pusher:subscription_succeeded` event. See the
[bundled example](../example/src/index.ts) for this pattern.

## Receiving events

Listening to a selector starts the channel subscription if needed. Selectors
for the same channel share that subscription.

If a subscription acknowledgement times out, the driver reconnects automatically
once for that channel. If the retry also times out, the connection stays open and
the expired acknowledgement is ignored. Start listening to a new selector for the
affected channel to retry on a fresh connection. A successful acknowledgement
restores the channel's automatic recovery.

| Method | Stream emits |
| --- | --- |
| `select(channelName, eventName)` | Data for the requested event. Presence member events are converted to `{id, info}`. |
| `selectWithMetadata(channelName, eventName)` | `{data, metadata}` with `metadata.user_id` when Pusher supplies it. Encrypted channels emit empty metadata. |
| `selectMembers(channelName)` | The current presence roster as an array of `{id, info}` members, updated as members join or leave. Emits `[]` on connection resets. |
| `selectMemberAdded(channelName)` | The `{id, info}` member that joined. |
| `selectMemberRemoved(channelName)` | The `{id, info}` member that left. |

The three member selectors require a channel name beginning with `presence-`.

`selectMembers(channelName)` emits the current roster for an already subscribed
channel, or the first synchronized roster on subscription success. An active
selector emits `[]` when the connection enters `connecting` or `disconnected`,
even before the first subscription acknowledgement.

To distinguish a reset from a synchronized empty roster, observe
`select(channelName, "pusher:subscription_succeeded")` and
`selectChannelResets()` from the start of the subscription. Initialize readiness
to false, set it to true on that channel's success event, and clear it on every
reset until the next success event. Track readiness from these signals
independently of the roster's length.

To isolate a component, use `@cycle/isolate` with a string scope. The driver's
`isolateSource(source, scope)` and `isolateSink(sink, scope)` hooks both apply
the [same channel namespace](../README.md#isolation).

## Sending client events

Return a stream of `{channelName, eventName, data}` payloads on the driver's
sink. Start listening on the target channel to register it. The driver queues
payloads until the connection and channel subscription are ready. Use a
`client-` event name on an authorized private or presence channel with Client
Events enabled.

An accepted send keeps the channel subscribed after its last receive listener
stops. Call `releaseOutboundChannel(channelName)` when leaving a room to clear
that hold. The driver releases the subscription once no receive listeners or
queued sends remain. On an isolated source, pass the same local channel name
you use with `select`. A later accepted send can retain the channel again.

Sends to registered public channels are rejected before queueing and emit a
`public-channel` error through `selectSendErrors(channelName)`.

Use that selector to observe other failures for the channel, including authorization
failures, subscription confirmation timeouts, connection failures, and overflow of
the 1,000-event pending queue shared across channels. See
[Client events](../README.md#client-events) for the error reasons and queue behavior.

The optional `onSendFailure` callback receives the payload and a `reason` of
`invalid-event-name`, `channel-not-found`, `trigger-rejected`, or `trigger-error`.
For `trigger-error`, it also receives the thrown `error`. See
[Send failures](../README.md#send-failures) for the conditions behind each reason.
