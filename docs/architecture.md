# Architecture

Start with [`src/index.ts`](../src/index.ts), the package entry point. It exports
`makePusherDriver` and the types defined in [`src/interfaces.ts`](../src/interfaces.ts).
This guide describes the source in this repository.

## Follow an event through the driver

- **Outgoing events.** [`src/driver.ts`](../src/driver.ts) creates the Pusher client
  from the app key and options. The driver subscribes to the Cycle.js sink and
  validates that `eventName` starts with `client-` before looking up the channel.
  It passes each payload's `eventName` and `data` to the registered channel's
  `trigger` method. If a selector registered the name, a send can create or
  reinstate its subscription without binding a receive handler.
  [`src/outbound.ts`](../src/outbound.ts) queues private and presence client events
  until Pusher confirms the subscription. The optional failure callback reports
  invalid event names, missing channels, failed subscriptions, and rejected or
  throwing triggers. A channel used for sending stays registered after its
  receive listeners leave.
- **Incoming events.** The driver returns a
  [`MainPusherSource`](../src/MainPusherSource.ts) backed by the same client.
  The first stream listener for a channel starts the Pusher subscription if
  needed and binds a global event handler. Active streams for the channel share
  that handler, which delivers event data directly to listeners registered for
  the matching event name. Starting another selector can retry a failed
  authorization on the same channel. After the last listener leaves, the source
  unbinds the handler and releases the subscription if the channel has only been
  used to receive events.
- **Presence rosters.** `selectMembers` reads the Pusher presence channel's roster
  if the channel is already subscribed and updates it on subscription success,
  member joins, and member departures. Active roster selectors share one
  conversion per update and each selector receives its own copy.
  [`src/members.ts`](../src/members.ts) defines those events and converts the roster
  to an array of `{id, info}` objects.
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
