# Architecture

Start with [`src/index.ts`](../src/index.ts), the package entry point. It exports
`makePusherDriver` and the types defined in [`src/interfaces.ts`](../src/interfaces.ts).
This guide describes the source in this repository.

## Follow an event through the driver

- **Outgoing events.** [`src/driver.ts`](../src/driver.ts) creates the Pusher client
  from the app key and options, validates that outgoing event names start with
  `client-`, and forwards valid payloads to `MainPusherSource`. The source queues
  payloads for registered channels until their subscriptions succeed, then passes
  `eventName` and `data` to the channel's `trigger` method. `selectSendErrors` exposes
  send failures by channel. The optional `onSendFailure` callback receives invalid
  event name, missing-channel, and trigger failures.
- **Incoming events.** The driver returns a
  [`MainPusherSource`](../src/MainPusherSource.ts) backed by the same client.
  Each selector requests a Pusher subscription, so a new selector can retry
  after authorization fails. The source binds one global event handler per
  channel. The handler looks up active selectors by event name and delivers the
  event data directly to them.
- **Presence rosters.** `selectMembers` reads the Pusher presence channel's roster
  if the channel is already subscribed and updates it on subscription success,
  member joins, and member departures. [`src/members.ts`](../src/members.ts) defines
  those events and converts the roster to an array of `{id, info}` objects.
- **Isolation.** [`src/isolation.ts`](../src/isolation.ts) wraps source selectors and
  maps outgoing sink payloads to scoped channel names.
  [`src/scope.ts`](../src/scope.ts) applies the same rewrite on both paths, placing
  the scope after any reserved Pusher channel prefix.

## See the pieces in use

Read [`example/src/index.ts`](../example/src/index.ts) to see how a Cycle.js app
registers the driver, maps incoming event data to DOM output, and supplies a
stream of outgoing payloads. [`test/driver.test.js`](../test/driver.test.js) covers
the driver wiring, and [`test/presence.test.js`](../test/presence.test.js) covers
presence selectors.
