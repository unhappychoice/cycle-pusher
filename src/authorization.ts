import Pusher, {Channel, Options} from "pusher-js";
import {KeyRefresh, type TrackRequest} from "./keyRefresh";

type ChannelAuthorizer = Pusher["config"]["channelAuthorizer"];
type AjaxTransport = ReturnType<typeof Pusher.Runtime.getAuthorizers>["ajax"];
type TransportOptions = Parameters<AjaxTransport>[2];
type AuthorizationRequest = {abort(): void};
type AuthorizationCallback = Parameters<ChannelAuthorizer>[1];
type AuthorizationTransport = Pusher["connection"]["connection"];
type SignInWaiters = {ready: boolean; callbacks: Set<() => void>};
type PendingRequests = Map<AuthorizationTransport, PendingAuthorizations>;
type PendingAuthorizations = {
    cancellations: Set<() => void>;
    keyRefreshes: Map<Channel, KeyRefresh>;
    close: () => void;
};

const AUTHORIZATION_TIMEOUT_MS = 10_000;
const ENCRYPTED_CHANNEL_PREFIX = "private-encrypted-";
// A 32-byte secretbox key is encoded as 43 Base64 characters and one pad character.
const ENCRYPTED_CHANNEL_SECRET = /^[A-Za-z0-9+/]{43}=$/;

export const resolveAuthorization = (configuration: Options) => {
    const {options, transportOptions} = resolveChannelAuthorization(configuration);
    const userAuthentication = {
        endpoint: "/pusher/user-auth",
        transport: "ajax" as const,
        ...configuration.userAuthentication
    };
    return {
        options: Object.create(options, {
            userAuthentication: {value: userAuthentication, enumerable: true}
        }) as Options,
        userAuthentication,
        transportOptions
    };
};

type ResolvedAuthorization = ReturnType<typeof resolveAuthorization>;

const createAuthorizationRequest = () => {
    let request: AuthorizationRequest | undefined;
    let cancelled = false;
    return {
        start(send: () => AuthorizationRequest | undefined) {
            if (cancelled) return;
            request = send();
            if (cancelled) request?.abort();
        },
        abort() {
            cancelled = true;
            request?.abort();
        }
    };
};

const installUserAuthentication = (
    socket: Pusher,
    authentication: ResolvedAuthorization["userAuthentication"],
    pending: PendingRequests
): void => {
    const jsonp = authentication.transport === "jsonp";
    if (!jsonp && authentication.transport !== "ajax") return;
    if ("customHandler" in authentication && authentication.customHandler != null) return;

    let cancelPending: (() => void) | undefined;
    const {connection} = socket;
    socket.config.userAuthenticator = (params, callback) => {
        cancelPending?.();
        const transport = connection.connection;
        const {socketId} = params;
        const request = createAuthorizationRequest();
        const isCurrent = () =>
            transport && connection.connection === transport && connection.socket_id === socketId;
        const release = () => {
            cancelPending = undefined;
            clearTimeout(timer);
            untrack();
        };
        const cancel = () => {
            if (cancelPending !== cancel) return;
            release();
            request.abort();
        };
        const timer = setTimeout(() => {
            if (cancelPending !== cancel) return;
            try {
                cancel();
            } finally {
                if (isCurrent()) callback(new Error("User authentication timed out"), null);
            }
        }, AUTHORIZATION_TIMEOUT_MS);
        cancelPending = cancel;
        const untrack = trackRequest(pending, transport, cancel);
        const onResult: Parameters<typeof socket.config.userAuthenticator>[1] = (error, data) => {
            if (cancelPending !== cancel) return;
            release();
            if (!isCurrent()) return;
            if (error) return callback(sanitizeAjaxError(error, "User authentication"), data);
            if (typeof data?.auth !== "string" || typeof data.user_data !== "string") {
                return callback(new Error("Invalid user authentication response"), null);
            }
            callback(null, data);
        };
        try {
            const query = composeAuthorizationQuery(authentication, {socketId});
            if (query instanceof Error) return onResult(query, null);
            request.start(() =>
                jsonp
                    ? authorizeJsonp(authentication, query, onResult, "User authentication")
                    : requestAjax(authentication, query, "user-authentication", onResult)
            );
        } catch (error) {
            if (cancelPending !== cancel) throw error;
            onResult(new Error(`${jsonp ? "JSONP" : "AJAX"} user authentication setup failed`), null);
        }
    };
};

const resolveChannelAuthorization = (options: Options) => {
    if ("channelAuthorization" in options) {
        const channelAuthorization = {
            endpoint: "/pusher/auth",
            transport: "ajax" as const,
            ...options.channelAuthorization
        };
        const transportOptions =
            (channelAuthorization.transport === "ajax" || channelAuthorization.transport === "jsonp") &&
            !("customHandler" in channelAuthorization && channelAuthorization.customHandler != null)
                ? channelAuthorization
                : undefined;
        return {options: withChannelAuthorization(options, channelAuthorization), transportOptions};
    }

    const transport = options.authTransport || "ajax";
    if ("authorizer" in options || (transport !== "ajax" && transport !== "jsonp")) {
        return {options};
    }
    const {params, headers} = options.auth ?? {};
    const transportOptions: TransportOptions = {
        endpoint: options.authEndpoint || "/pusher/auth",
        transport,
        params,
        headers
    };
    return {options: withChannelAuthorization(options, transportOptions), transportOptions};
};

export type ChannelAuthorization = {
    cancelInitial(channel: Channel): boolean;
    cancelKeyRefresh(channel: Channel): void;
    dispose(): void;
};

export const installAuthorization = (
    socket: Pusher,
    {userAuthentication, transportOptions}: ResolvedAuthorization
): ChannelAuthorization => {
    const initial = new WeakMap<Channel, () => void>();
    const {channelAuthorizer} = socket.config;
    const signInWaiters = new WeakMap<Promise<unknown>, SignInWaiters>();
    const pending = new Map<AuthorizationTransport, PendingAuthorizations>();
    installUserAuthentication(socket, userAuthentication, pending);
    const reset = () =>
        Array.from(pending.values(), ({cancellations}) => [...cancellations]).forEach(cancellations =>
            cancellations.forEach(cancel => cancel())
        );
    const {connection} = socket;
    connection.bind("connecting", reset);
    connection.bind("disconnected", reset);

    socket.config.channelAuthorizer = (params, callback) => {
        const transport = connection.connection;
        const group = pending.get(transport) ?? createPendingAuthorizations();
        const {keyRefreshes} = group;
        const channel = socket.channel(params.channelName);
        const isCurrentSocket = () =>
            Boolean(transport) &&
            connection.connection === transport &&
            connection.state === "connected" &&
            connection.socket_id === params.socketId;
        const track: TrackRequest = cancel => trackRequest(pending, transport, cancel, group);

        if (
            channel &&
            !channel.subscriptionPending &&
            params.channelName.startsWith(ENCRYPTED_CHANNEL_PREFIX)
        ) {
            const existing = keyRefreshes.get(channel);
            if (existing?.socketId === params.socketId) return existing.enqueue(callback);
            const refresh = new KeyRefresh(
                params.socketId,
                (deliver, trackRequest) => authorizeChannel(params, deliver, trackRequest),
                () => isCurrentSocket() && socket.channel(params.channelName) === channel,
                () => {
                    if (keyRefreshes.get(channel) === refresh) keyRefreshes.delete(channel);
                    release();
                }
            );
            keyRefreshes.set(channel, refresh);
            const release = track(refresh.cancel);
            return refresh.enqueue(callback);
        }

        authorizeChannel(
            params,
            (error, data) => {
                if (isCurrentSocket()) callback(error, data);
            },
            cancel => {
                if (channel?.subscriptionPending) initial.set(channel, cancel);
                const release = track(cancel);
                return () => {
                    if (channel && initial.get(channel) === cancel) initial.delete(channel);
                    release();
                };
            }
        );
    };

    const authorizeChannel = (
        params: Parameters<ChannelAuthorizer>[0],
        deliver: AuthorizationCallback,
        track: TrackRequest
    ) => {
        const request = createAuthorizationRequest();
        let responseReceived = false;
        let removeSignInWaiter: (() => void) | undefined;
        let settled = false;
        const settle = () => {
            if (settled) return false;
            settled = true;
            removeSignInWaiter?.();
            clearTimeout(timer);
            release();
            return true;
        };
        const abort = () => {
            if (!responseReceived) request.abort();
        };
        const cancel = () => {
            if (settle()) abort();
        };
        const timer = setTimeout(() => {
            if (!settle()) return;
            try {
                abort();
            } finally {
                deliver(new Error("Channel authorization timed out"), null);
            }
        }, AUTHORIZATION_TIMEOUT_MS);

        const release = track(cancel);
        let resultDelivered = false;
        const finish: AuthorizationCallback = (error, data) => {
            if (!settle()) return;
            deliver(error, data);
            resultDelivered = true;
        };
        const onResult: AuthorizationCallback = (error, data) => {
            if (responseReceived || settled) return;
            responseReceived = true;
            if (error) return finish(transportOptions ? error : toAuthorizationError(error), data);
            let response: ReturnType<typeof normalizeChannelAuthorization>;
            try {
                response = normalizeChannelAuthorization(params.channelName, data);
            } catch (error) {
                return finish(toAuthorizationError(error), null);
            }
            if (response instanceof Error) return finish(response, null);
            // Keep the deadline active until Pusher can process an auth-only presence response.
            if (params.channelName.startsWith("presence-") && response.channel_data == null) {
                const signIn = socket.user.signinDonePromise;
                const fail = () =>
                    finish(
                        new Error("Presence authorization requires channel_data or an authenticated user"),
                        null
                    );
                if (!signIn) return fail();
                removeSignInWaiter = waitForSignIn(signInWaiters, signIn, () =>
                    socket.user.user_data == null ? fail() : finish(null, response)
                );
                return;
            }
            finish(null, response);
        };
        try {
            if (transportOptions) {
                const query = composeAuthorizationQuery(transportOptions, params);
                if (query instanceof Error) return onResult(query, null);
                const authorize = transportOptions.transport === "jsonp" ? authorizeJsonp : authorizeAjax;
                request.start(() => authorize(transportOptions, query, onResult));
            } else {
                channelAuthorizer(params, onResult);
            }
        } catch (error) {
            if (!transportOptions && resultDelivered) return;
            if (!settle()) throw error;
            if (!transportOptions) return deliver(toAuthorizationError(error), null);
            const name = transportOptions.transport === "jsonp" ? "JSONP" : "AJAX";
            deliver(new Error(`${name} channel authorization setup failed`), null);
        }
    };

    return {
        cancelInitial(channel) {
            const cancel = initial.get(channel);
            if (!cancel) return false;
            cancel();
            return true;
        },
        cancelKeyRefresh(channel) {
            pending.forEach(({keyRefreshes}) => keyRefreshes.get(channel)?.cancel());
        },
        dispose() {
            connection.unbind("connecting", reset);
            connection.unbind("disconnected", reset);
            reset();
        }
    };
};

type AuthorizationData = Parameters<AuthorizationCallback>[1];

const normalizeChannelAuthorization = (
    channelName: string,
    data: AuthorizationData
): NonNullable<AuthorizationData> | Error => {
    const encrypted = channelName.startsWith(ENCRYPTED_CHANNEL_PREFIX);
    const sharedSecret = encrypted ? data?.shared_secret : undefined;
    if (encrypted && (typeof sharedSecret !== "string" || !ENCRYPTED_CHANNEL_SECRET.test(sharedSecret))) {
        return new Error("Invalid shared_secret for encrypted channel");
    }
    const channelData = data?.channel_data;
    if (channelName.startsWith("presence-")) {
        if (data == null) return new Error("Invalid presence authorization response");
        if (channelData != null && !isValidPresenceChannelData(channelData)) {
            return new Error("Invalid presence authorization channel_data");
        }
    }
    const auth = data?.auth;
    if (typeof auth !== "string")
        return new Error("Channel authorization response must contain an auth string");
    return {
        auth,
        ...(channelData === undefined ? {} : {channel_data: channelData}),
        ...(sharedSecret === undefined ? {} : {shared_secret: sharedSecret})
    };
};

const waitForSignIn = (
    groups: WeakMap<Promise<unknown>, SignInWaiters>,
    signIn: Promise<unknown>,
    callback: () => void
): (() => void) => {
    let group = groups.get(signIn);
    if (!group) {
        group = {ready: false, callbacks: new Set()};
        groups.set(signIn, group);
        observeSignIn(signIn, group);
    }
    const {callbacks} = group;
    callbacks.add(callback);
    if (group.ready) void Promise.resolve().then(() => callbacks.delete(callback) && callback());
    return () => callbacks.delete(callback);
};

const observeSignIn = (signIn: Promise<unknown>, group: SignInWaiters): void => {
    void signIn.then(() => {
        group.ready = true;
        group.callbacks.forEach(callback => {
            void Promise.resolve().then(() => group.callbacks.delete(callback) && callback());
        });
    });
};

const trackRequest = (
    pending: PendingRequests,
    transport: AuthorizationTransport,
    cancel: () => void,
    group = pending.get(transport) ?? createPendingAuthorizations()
) => {
    const {cancellations, close} = group;
    cancellations.add(cancel);
    if (cancellations.size === 1) {
        pending.set(transport, group);
        transport?.bind("closed", close);
    }
    return () => {
        if (!cancellations.delete(cancel)) return;
        if (cancellations.size === 0) {
            pending.delete(transport);
            transport?.unbind("closed", close);
        }
    };
};

const createPendingAuthorizations = (): PendingAuthorizations => {
    const cancellations = new Set<() => void>();
    return {
        cancellations,
        keyRefreshes: new Map(),
        close: () => [...cancellations].forEach(cancel => cancel())
    };
};

const toAuthorizationError = (error: unknown): Error => {
    const fallbackMessage = "Channel authorization failed";
    try {
        if (error instanceof Error) {
            const message = String(error.message);
            if (!("status" in error)) return new Error(message);
            // Preserve Pusher's HTTPAuthError prototype for its instanceof check.
            return Object.create(Object.getPrototypeOf(error), {
                message: {value: message},
                status: {value: error.status},
                toString: {value: () => message}
            });
        }
        return Object.assign(new Error(error == null ? fallbackMessage : String(error)), {cause: error});
    } catch {
        return Object.assign(new Error(fallbackMessage), {cause: error});
    }
};

const withChannelAuthorization = (
    options: Options,
    channelAuthorization: Options["channelAuthorization"]
): Options =>
    Object.create(options, {
        channelAuthorization: {value: channelAuthorization, enumerable: true}
    });

const isValidPresenceChannelData = (channelData: unknown): boolean => {
    if (typeof channelData !== "string") return false;
    try {
        const userId = JSON.parse(channelData)?.user_id;
        return typeof userId === "string" || typeof userId === "number";
    } catch {
        return false;
    }
};

const reservedAuthorizationParams = {
    "Channel authorization": ["socket_id", "channel_name"],
    "User authentication": ["socket_id"]
};
const reservedJsonpParams = {
    "Channel authorization": [...reservedAuthorizationParams["Channel authorization"], "callback"],
    "User authentication": [...reservedAuthorizationParams["User authentication"], "callback"]
};
type AuthKind = keyof typeof reservedJsonpParams;

const composeAuthorizationQuery = (
    options: TransportOptions,
    params: {socketId: string; channelName?: string}
): string | Error => {
    const customEntries = customParamEntries(options);
    const kind = params.channelName === undefined ? "User authentication" : "Channel authorization";
    const reservedParams =
        options.transport === "jsonp" ? reservedJsonpParams[kind] : reservedAuthorizationParams[kind];
    const reservedEntry = customEntries.find(([key]) => reservedParams.indexOf(key) !== -1);
    const reservedField = reservedEntry?.[0] ?? reservedEndpointField(options.endpoint, reservedParams);
    if (reservedField) return new Error(`Reserved ${kind.toLowerCase()} parameter: ${reservedField}`);
    const queryParams: [string, string | undefined][] = [["socket_id", params.socketId]];
    if (params.channelName !== undefined) queryParams.push(["channel_name", params.channelName]);
    return encodeQuery(queryParams.concat(customEntries));
};

const customParamEntries = (options: TransportOptions) => [
    ...paramEntries(options.params),
    ...paramEntries(options.paramsProvider?.())
];

const encodeQuery = (entries: [string, string | undefined][]): string =>
    entries
        .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
        .join("&");

const withoutFragment = (endpoint: string): string => {
    const fragmentIndex = endpoint.indexOf("#");
    return fragmentIndex === -1 ? endpoint : endpoint.slice(0, fragmentIndex);
};

const reservedEndpointField = (endpoint: string, reservedParams: string[]): string | undefined => {
    const url = withoutFragment(endpoint);
    const queryStart = url.indexOf("?");
    if (queryStart === -1) return undefined;
    const params = new URLSearchParams(url.slice(queryStart));
    return reservedParams.find(key => params.has(key));
};

const buildJsonpUrl = (endpoint: string, query: string): string => {
    const url = withoutFragment(endpoint);
    const separator = url.includes("?") ? "&" : "?";
    return `${url}${separator}${query}${endpoint.slice(url.length)}`;
};

const authorizeJsonp = <T>(
    options: TransportOptions,
    query: string,
    callback: (error: Error | null, data: T | null) => void,
    kind: AuthKind = "Channel authorization"
): AuthorizationRequest | undefined => {
    // Share Pusher's browser callback IDs with its other JSONP authorizers.
    const runtime = Pusher.Runtime as typeof Pusher.Runtime & {
        nextAuthCallbackID: number;
        getDocument(): Document;
    };
    const id = runtime.nextAuthCallbackID;
    const callbackName = encodeURIComponent(`Pusher.auth_callbacks['${id}']`);
    const url = buildJsonpUrl(options.endpoint, `callback=${callbackName}&${query}`);
    runtime.nextAuthCallbackID++;
    const callbacks = Pusher.auth_callbacks;
    const document = runtime.getDocument();
    const script = document.createElement("script");
    const abort = () => {
        delete callbacks[id];
        script.onerror = script.onload = null;
        script.remove();
    };
    const finish: typeof callback = (error, data) => {
        abort();
        callback(error, data);
    };
    script.src = url;
    script.onerror = () => finish(new Error(`${kind} script failed to load`), null);
    script.onload = () => finish(new Error(`JSONP ${kind.toLowerCase()} failed`), null);
    callbacks[id] = (data: T) => finish(null, data);
    try {
        const head = document.head || document.documentElement;
        head.insertBefore(script, head.firstChild);
    } catch (error) {
        abort();
        throw error;
    }
    return {abort};
};

const authorizeAjax = (
    options: TransportOptions,
    query: string,
    callback: AuthorizationCallback
): AuthorizationRequest | undefined => {
    const onResult: AuthorizationCallback = (error, data) =>
        callback(sanitizeAjaxError(error, "Channel authorization"), data);
    return requestAjax(options, query, "channel-authorization", onResult);
};

const requestAjax = (
    options: TransportOptions,
    query: string,
    kind: "channel-authorization" | "user-authentication",
    callback: Parameters<AjaxTransport>[4]
): AuthorizationRequest | undefined => {
    const runtime = Pusher.Runtime;
    // Pusher 8's AJAX transport returns the XHR even though the shared transport type returns void.
    const ajax = runtime.getAuthorizers()["ajax"] as (
        ...args: Parameters<AjaxTransport>
    ) => AuthorizationRequest | undefined;
    return ajax(runtime, query, options, kind as Parameters<AjaxTransport>[3], callback);
};

const sanitizeAjaxError = (error: Error | null, kind: AuthKind): typeof error => {
    if (!error || !("status" in error) || typeof error.status !== "number") return error;
    const {status} = error;
    const message =
        status === 200
            ? `JSON returned from ${kind.toLowerCase().replace(" ", "-")} endpoint was invalid`
            : `${kind} request failed with HTTP status ${status}`;
    // Pusher checks its internal HTTPAuthError class before including the status in the event.
    const HTTPAuthError = error.constructor as new (status: number, message: string) => Error;
    return new HTTPAuthError(status, message);
};

const paramEntries = (params?: Record<string, string>): [string, string | undefined][] =>
    params ? Object.keys(params).map(key => [key, params[key]]) : [];
