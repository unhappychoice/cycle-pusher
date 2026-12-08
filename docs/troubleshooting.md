# FAQ and troubleshooting

These answers apply to the [current source build](../README.md#build-from-source).
For npm `2.0.9`, see the [published package notes](../README.md#usage-with-npm-209).

## A private or presence channel fails to subscribe

Listen to `sources.pusher.select(channelName, "pusher:subscription_error")` to
inspect authorization failures. Check the `channelAuthorization` settings and
make sure the endpoint authorizes the actual channel name. If the component is
isolated, that name includes its scope. For example, `private-chat` in scope
`room` is authorized as `private-room.chat`.

If authorization fails synchronously before an error listener is attached, the
first error listener can replay the buffered failure without starting another
authorization attempt.

After inspecting the error and fixing the authorization problem, call
`sources.pusher.select(channelName, messageEventName)` to create a fresh message
selector for the same channel. Call `.addListener({ next: handleMessage })` on
the returned stream to retry authorization on the existing connection.
Calling `select` alone only creates the stream.

## A presence roster has not emitted yet

`selectMembers` emits the current roster when the presence channel is already
subscribed. Otherwise, it waits for subscription success. Check for an
authorization failure if the first roster never arrives. All three membership
selectors require a channel name beginning with `presence-`.

## A selector throws before it subscribes

Channel names such as `constructor`, `__proto__`, and `toString` conflict with
inherited JavaScript properties. Rename the channel and use the new name on
both the publishing and receiving sides.
