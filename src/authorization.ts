import Pusher, {Options} from "pusher-js";

type ChannelAuthorizer = Pusher["config"]["channelAuthorizer"];
type AjaxTransport = ReturnType<typeof Pusher.Runtime.getAuthorizers>["ajax"];
type AjaxOptions = Parameters<AjaxTransport>[2];
type AuthorizationRequest = {abort(): void};
type AuthorizationCallback = Parameters<ChannelAuthorizer>[1];

const AUTHORIZATION_TIMEOUT_MS = 10_000;
const ENCRYPTED_CHANNEL_PREFIX = "private-encrypted-";
// A 32-byte secretbox key is encoded as 43 Base64 characters and one pad character.
const ENCRYPTED_CHANNEL_SECRET = /^[A-Za-z0-9+/]{43}=$/;

export const installChannelAuthorization = (socket: Pusher, options: Options): (() => void) => {
    const {channelAuthorizer} = socket.config;
    const ajaxOptions = getAjaxOptions(options);
    const pending = new Set<() => void>();
    const reset = () => [...pending].forEach(cancel => cancel());
    const {connection} = socket;
    connection.bind("connecting", reset);
    connection.bind("disconnected", reset);

    socket.config.channelAuthorizer = (params, callback) => {
        const transport = connection.connection;
        let abortRequested = false;
        let request: AuthorizationRequest | undefined;
        const settle = () => {
            if (!pending.delete(cancel)) return false;
            clearTimeout(timer);
            transport?.unbind("closed", cancel);
            return true;
        };
        const abort = () => {
            abortRequested = true;
            request?.abort();
        };
        const cancel = () => {
            if (settle()) abort();
        };
        const deliver: AuthorizationCallback = (error, data) => {
            if (connection.state === "connected" && connection.socket_id === params.socketId) {
                callback(error, data);
            }
        };
        const timer = setTimeout(() => {
            if (!settle()) return;
            try {
                abort();
            } finally {
                deliver(new Error("Channel authorization timed out"), null);
            }
        }, AUTHORIZATION_TIMEOUT_MS);

        pending.add(cancel);
        transport?.bind("closed", cancel);
        const onResult: AuthorizationCallback = (error, data) => {
            if (!settle()) return;
            if (!error && params.channelName.startsWith(ENCRYPTED_CHANNEL_PREFIX)) {
                const secret = data?.shared_secret;
                if (typeof secret !== "string" || !ENCRYPTED_CHANNEL_SECRET.test(secret)) {
                    return deliver(new Error("Invalid shared_secret for encrypted channel"), null);
                }
            }
            if (!error && params.channelName.startsWith("presence-")) {
                if (data == null) return deliver(new Error("Invalid presence authorization response"), null);
                const {channel_data} = data;
                if (channel_data != null && !isValidPresenceChannelData(channel_data)) {
                    return deliver(new Error("Invalid presence authorization channel_data"), null);
                }
            }
            deliver(error, data);
        };
        try {
            if (ajaxOptions) {
                request = authorizeAjax(ajaxOptions, params, onResult);
                if (abortRequested) request?.abort();
            } else {
                channelAuthorizer(params, onResult);
            }
        } catch (error) {
            settle();
            throw error;
        }
    };

    return () => {
        connection.unbind("connecting", reset);
        connection.unbind("disconnected", reset);
        reset();
    };
};

const isValidPresenceChannelData = (channelData: string): boolean => {
    try {
        const userId = JSON.parse(channelData)?.user_id;
        return typeof userId === "string" || typeof userId === "number";
    } catch {
        return false;
    }
};

const getAjaxOptions = (options: Options): AjaxOptions | undefined => {
    if ("channelAuthorization" in options) {
        const auth = options.channelAuthorization;
        if (auth && "customHandler" in auth && auth.customHandler != null) return;
        const configured = {endpoint: "/pusher/auth", transport: "ajax" as const, ...auth};
        return configured.transport === "ajax" ? configured : undefined;
    }

    if ("authorizer" in options || (options.authTransport && options.authTransport !== "ajax")) return;
    const {params, headers} = options.auth ?? {};
    return {endpoint: options.authEndpoint || "/pusher/auth", transport: "ajax", params, headers};
};

const authorizeAjax = (
    options: AjaxOptions,
    params: Parameters<ChannelAuthorizer>[0],
    callback: Parameters<ChannelAuthorizer>[1]
): AuthorizationRequest | undefined => {
    const queryParams: [string, string | undefined][] = [
        ["socket_id", params.socketId],
        ["channel_name", params.channelName],
        ...paramEntries(options.params),
        ...paramEntries(options.paramsProvider?.())
    ];
    const query = queryParams
        .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
        .join("&");
    const runtime = Pusher.Runtime;
    // Pusher 8's AJAX transport returns the XHR even though the shared transport type returns void.
    const ajax = runtime.getAuthorizers().ajax as (
        ...args: Parameters<AjaxTransport>
    ) => AuthorizationRequest | undefined;
    const onResult: AuthorizationCallback = (error, data) => callback(sanitizeAjaxError(error), data);
    return ajax(runtime, query, options, "channel-authorization" as Parameters<AjaxTransport>[3], onResult);
};

const sanitizeAjaxError = (error: Parameters<AuthorizationCallback>[0]): typeof error => {
    // Pusher's AJAX authorizer only reports an error with status 200 when JSON parsing fails.
    if (!error || !("status" in error) || error.status !== 200) return error;
    // Pusher checks its internal HTTPAuthError class before including the status in the event.
    const HTTPAuthError = error.constructor as new (status: number, message: string) => Error;
    return new HTTPAuthError(error.status, "JSON returned from channel-authorization endpoint was invalid");
};

const paramEntries = (params?: Record<string, string>): [string, string | undefined][] => {
    const entries: [string, string | undefined][] = [];
    for (const key in params) entries.push([key, params[key]]);
    return entries;
};
