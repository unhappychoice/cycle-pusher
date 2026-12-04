# FAQ and troubleshooting

These answers apply to the [current source build](../README.md#build-from-source).
For npm `2.0.9`, see the [published package notes](../README.md#usage-with-npm-209).

## A private or presence channel fails to subscribe

Listen to `sources.pusher.select(channelName, "pusher:subscription_error")` to
inspect authorization failures. Check the `channelAuthorization` settings and
make sure the endpoint authorizes the actual channel name. If the component is
isolated, that name includes its scope. For example, `private-chat` in scope
`room` is authorized as `private-room.chat`.

After fixing the authorization problem, call `select` again for the same
channel to retry the subscription on the existing connection.

## A presence roster has not emitted yet

`selectMembers` emits the current roster when the presence channel is already
subscribed. Otherwise, it waits for subscription success. Check for an
authorization failure if the first roster never arrives. All three membership
selectors require a channel name beginning with `presence-`.

## A selector throws before it subscribes

Channel names such as `constructor`, `__proto__`, and `toString` conflict with
inherited JavaScript properties. Rename the channel and use the new name on
both the publishing and receiving sides.
