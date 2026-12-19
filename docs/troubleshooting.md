# FAQ and troubleshooting

These answers apply to the [current source build](../README.md#build-from-source).
For npm `2.0.9`, see the [published package notes](../README.md#usage-with-npm-209).

## A private or presence channel fails to subscribe

Listen to `sources.pusher.select(channelName, "pusher:subscription_error")` to
inspect authorization failures. Check the `channelAuthorization` settings and
make sure the endpoint authorizes the actual channel name. If the component is
isolated, that name includes its scope. For example, `private-chat` in scope
`room` is authorized as `private-room.chat`.

For built-in AJAX authorization, a `pusher:subscription_error` with type
`AuthError` can help narrow down the problem.

| Error | What to check |
| --- | --- |
| `AJAX channel authorization setup failed` | Check the endpoint URL, request headers, and any functions that supply headers or parameters. The driver reports a generic message if request setup throws. |
| `Channel authorization request failed with HTTP status 403` | Check that the requester is authenticated and has access to the requested channel. For other HTTP failures, use the event's `status` and check the authorization server logs. |
| `JSON returned from channel-authorization endpoint was invalid` | The request returned HTTP 200. Check that the endpoint returned valid JSON, such as a signed authorization response, instead of an HTML page. |
| `Channel authorization response must contain an auth string` | The response parsed as JSON. Check that it contains a string-valued `auth` field. |

The driver's HTTP failure messages omit the endpoint URL and response body.

Whether a late error listener receives a synchronous failure depends on when
authorization runs.

- **Already connected.** If authorization fails during the driver's explicit
  subscription call and no error listener is attached, the driver buffers the
  failure. The first error listener can receive it without retrying.
- **Message listener started before connection.** Pusher subscribes automatically
  when it connects, after the driver's call has returned. Even a synchronous
  failure then goes unbuffered. Starting a new `pusher:subscription_error`
  selector on the failed channel retries authorization. Its listener receives
  only the new error if the retry fails, and no error if it succeeds.

To catch the automatic failure as it happens, call
`sources.pusher.select(channelName, "pusher:subscription_error").addListener({ next: handleError })`
before Pusher connects. If the failure has already occurred, keep the message
listener active and listen to `sources.pusher.selectSubscriptionState(channelName)`
before starting another event selector. A snapshot with `status: "failed"`
gives you the original error in `cause` without retrying authorization.

After inspecting the error and fixing the authorization problem, call
`sources.pusher.select(channelName, messageEventName)` to create a fresh message
selector for the same channel. Call `.addListener({ next: handleMessage })` on
the returned stream to retry authorization on the existing connection.
Calling `select` alone only creates the stream.

## A presence roster is missing or empty

`selectMembers` emits the current roster when the presence channel is already
subscribed. For an unsubscribed channel, the first synchronized roster arrives
on subscription success. If the connection enters `connecting` or
`disconnected` while the selector is active, it emits `[]` to clear the roster.
This can be the first emission, even while authorization is still pending.

An empty array can mean either a connection reset or a synchronized roster
with zero members. Track readiness by listening to
`select(channelName, "pusher:subscription_succeeded")` and
`selectChannelResets()` from the start of the subscription. Start with the
roster marked unsynchronized, mark it synchronized on that channel's success
event, and clear readiness on every reset until the next success event. Check
for an authorization failure if subscription success never arrives. All
three membership selectors require a channel name beginning with `presence-`.

## A selector throws before it subscribes

Match the exception message to the channel name or [isolation scope](../README.md#isolation)
that needs changing.

| Message fragment | What to check |
| --- | --- |
| `conflicts with an inherited property` | The driver checks the channel name after applying any scope. Rename unscoped channels such as `constructor`, `__proto__`, and `toString`. In scope `room`, selecting `constructor` works because the actual channel is `room.constructor`. |
| `A presence channel is required` | Use a `presence-` channel for `selectMembers`, `selectMemberAdded`, and `selectMemberRemoved`. |
| `Pusher isolation base channel names must not contain dots` | Pass only the local name to the isolated selector. For `private-room.messages` in scope `room`, select `private-messages`. |
| `changes the channel type` | Choose a scope that preserves the channel prefix. For example, use `room1` instead of `cache-room1` for `private-location` to avoid turning it into a cache channel. |

If you change the actual channel name, update the publisher and any authorization
rules to match.
