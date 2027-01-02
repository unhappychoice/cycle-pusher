# FAQ and troubleshooting

These answers apply to the [current source build](../README.md#build-from-source).
For npm `2.0.9`, see the [published package notes](../README.md#usage-with-npm-209).

## A private or presence channel fails to subscribe

If the subscription has already failed, keep the existing listener active and
inspect the [subscription state](./api-reference.md#subscription-state) first.
Listening to a new `pusher:subscription_error` selector can retry authorization
before you see the original failure. A state listener receives the current
`failed` snapshot without retrying.

```typescript
sources.pusher.selectSubscriptionState(channelName).addListener({
    next: state => {
        if (state.status !== "failed") return;
        const {cause} = state;
        const authError = typeof cause === "object" && cause !== null &&
            "type" in cause && cause.type === "AuthError";
        console.error("Subscription failed", {status: state.status, authError});
    }
});
```

Custom authorization errors can include credentials, endpoint URLs, or response
bodies. The driver preserves the failure in `state.cause` for your application.
Log only the subscription status and whether the failure is an `AuthError`, as
shown above. Sanitize any additional details before logging them.

Check the `channelAuthorization` settings and make sure the endpoint
authorizes the actual channel name. If the component is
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
| `Presence authorization requires channel_data or an authenticated user` | An `auth`-only response fails because configuring `userAuthentication` does not start sign-in. Have the server sign and return [`channel_data` containing a string or numeric `user_id`](../README.md#presence-channels) alongside `auth`. |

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
before Pusher connects.

After inspecting the error and fixing the authorization problem, call
`sources.pusher.select(channelName, messageEventName)` to create a fresh message
selector for the same channel. Call `.addListener({ next: handleMessage })` on
the returned stream to retry authorization on the existing connection.
Calling `select` alone only creates the stream.

## An encrypted channel reports `Invalid shared_secret for encrypted channel`

For a `private-encrypted-` channel, an authorization response containing only
`auth` fails with this `AuthError` before the client sends `pusher:subscribe`.
The same error occurs if `shared_secret` has the wrong format.

Use an [encryption-enabled Pusher server SDK](../README.md#encrypted-channels)
to authorize the channel. Return both the `auth` string and the SDK's
`shared_secret` unchanged. The driver expects a 32-byte key encoded as
43 standard Base64 characters followed by one `=`.

After correcting the response, [retry the subscription](#a-private-or-presence-channel-fails-to-subscribe)
by attaching a listener to a fresh message selector for the same channel.

## JSONP channel authorization fails

When `channelAuthorization.transport` is `"jsonp"`, check the `error` message
on the `pusher:subscription_error` event to identify where authorization stopped.

| Error | What to check |
| --- | --- |
| `JSONP channel authorization setup failed` | Check whether `paramsProvider` throws or the browser fails to insert the script. The driver hides the original exception because it can contain credentials in the request URL. |
| `Channel authorization script failed to load` | Check the browser's Network panel to see why the script request to the configured endpoint failed. |
| `JSONP channel authorization failed` | The script loaded without calling the callback. Make sure the endpoint invokes the function named by the request's `callback` parameter with the authorization response. If the endpoint accepts POST requests and returns plain JSON, use `transport: "ajax"`. |

## A presence roster is missing or empty

Check that the channel name starts with `presence-`. Listen to
[`selectSubscriptionState(channelName)`](./api-reference.md#subscription-state)
alongside `selectMembers(channelName)`. Even if you start listening after the
subscription succeeds, the state stream immediately reports the current status.

- `joining` — Hide the roster while waiting for subscription confirmation.
  `selectMembers` can emit `[]` before authorization finishes.
- `ready` — Display the synchronized roster. An empty array means the channel
  has no members.
- `failed` — Inspect `cause` and [check channel authorization](#a-private-or-presence-channel-fails-to-subscribe).

## A presence roster still shows old members after a connection loss

When the transport closes, the subscription returns to `joining` immediately.
Pusher can still report `connected` during the reconnect delay, and a new
`selectMembers` listener can receive the previous roster. Existing listeners
receive `[]` to clear the roster when Pusher enters `connecting` or `disconnected`.

Hide the old members as soon as the subscription leaves `ready`. Wait for the
channel to become `ready` again before displaying the resynchronized roster.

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
