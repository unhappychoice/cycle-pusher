# Architecture

Start with [`src/index.ts`](../src/index.ts), the package entry point. It exports
`makePusherDriver` and the types defined in [`src/interfaces.ts`](../src/interfaces.ts).
This guide describes the source in this repository.

## Follow an event through the driver

- **Outgoing events.** [`src/driver.ts`](../src/driver.ts) creates the Pusher client
  from the app key and options and forwards each truthy sink payload to
  [`MainPusherSource.send`](../src/MainPusherSource.ts). This method checks that
  `eventName` is a string starting with `client-` before looking up the channel.
  The source queues sends for registered private and presence channels until
  their subscriptions succeed, then passes `eventName` and `data` to the
  channel's `trigger` method. `selectSendErrors` exposes
  send failures by channel. The optional `onSendFailure` callback receives invalid
  event name, missing-channel, and trigger failures.
  Queued sends keep the channel registered until they are processed. An accepted
  send retains the channel until `releaseOutboundChannel` is called.
  [`PendingSends.release`](../src/pendingSends.ts) records how many sends are
  already queued for that channel so they can drain without renewing the hold.
- **Channel registration.** The first listener on a stream from `select`,
  `selectWithMetadata`, `selectMembers`, `selectMemberAdded`, `selectMemberRemoved`,
  or `selectSubscriptionState` registers the channel and starts its Pusher
  subscription if needed. Listening to `selectSendErrors` does not register
  the channel. If that is the only listener on a new channel, sending a valid
  client event makes the stream emit a `SendError` with reason
  `channel-not-registered`.
- **Incoming events.** In [`MainPusherSource`](../src/MainPusherSource.ts),
  `bindGlobal` installs one handler per channel that routes events by name to
  payload and roster selectors. `selectWithMetadata` uses this same handler
  for encrypted channels and for `pusher:subscription_error` on any channel.
  Both cases emit `{data, metadata: {}}`. For other events, metadata selectors
  share an event-specific handler so they can receive sender IDs.
  When an error listener retries authorization synchronously,
  `enqueueAuthorizationFailure` queues the next failure until the current
  notification finishes. This keeps failures in order across `select` and
  `selectWithMetadata` (see the [authorization tests](https://github.com/unhappychoice/cycle-pusher/blob/master/test/channel-authorization.test.js)).
  Starting another selector can retry a failed authorization on the same
  channel. The source unbinds each handler after its last listener leaves and
  releases the subscription once all receive and subscription state listeners
  are gone and the channel has no queued sends or outbound retention.
- **Presence rosters.** `selectMembers` reads the Pusher presence channel's roster
  if the channel is already subscribed and updates it on subscription success,
  member joins, and member departures. The roster clears when Pusher starts
  reconnecting or disconnects. Active roster selectors share one
  conversion per update and each selector receives its own copy.
  [`src/members.ts`](../src/members.ts) defines those events and converts the roster
  to an array of `{id, info}` objects.
- **Isolation.** [`src/isolation.ts`](../src/isolation.ts) wraps source selectors and
  maps outgoing sink payloads to scoped channel names.
  [`src/scope.ts`](../src/scope.ts) applies the same rewrite on both paths, placing
  the scope after any reserved Pusher channel prefix.

## See the pieces in use

Read [`example/src/index.ts`](https://github.com/unhappychoice/cycle-pusher/blob/master/example/src/index.ts) to see how a Cycle.js app
registers the driver, maps incoming event data to DOM output, and supplies a
stream of outgoing payloads. [`test/driver.test.js`](https://github.com/unhappychoice/cycle-pusher/blob/master/test/driver.test.js) covers
the driver wiring, and [`test/presence.test.js`](https://github.com/unhappychoice/cycle-pusher/blob/master/test/presence.test.js) covers
presence selectors.
