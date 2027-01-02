import Pusher, {Options} from "pusher-js";
import {loggingEnabled, withEventLog} from "./eventLog";
import {incomingLogPolicy, isSensitiveFrame} from "./incomingLog";

export const createPusherClient = (key: string, options: Options) => {
    const network = Pusher.Runtime?.getNetwork();
    // Pusher registers these callbacks synchronously and leaves them bound on disconnect.
    const events = ["online", "offline"].map(name => ({
        name,
        added: trackAdditions(network?.callbacks.get(name) ?? [])
    }));
    const socket = new Pusher(key, options);
    redactOutgoingLogs(socket);
    const connected = () => redactIncomingLogs(socket);
    socket.connection.bind("connected", connected);
    const release = events.map(({name, added}) =>
        added(network?.callbacks.get(name) ?? [])
            .filter(binding => {
                // A nested constructor claims its callbacks before the outer constructor returns.
                if (claimedBindings.has(binding)) return false;
                claimedBindings.add(binding);
                return true;
            })
            .map(
                ({fn, context}) =>
                    () =>
                        network.unbind(name, fn, context)
            )
    );
    return {
        socket,
        dispose: () => {
            socket.connection.unbind("connected", connected);
            release.forEach(bindings => bindings.forEach(unbind => unbind()));
            disposePusherClient(socket);
        }
    };
};

export const disposePusherClient = (socket: Pusher): void => {
    unregisterClient(socket);
    socket.disconnect();
    socket.allChannels().forEach(channel => socket.channels.remove(channel.name));
};

let pendingRemoval = new Set<Pusher>();

const unregisterClient = (socket: Pusher): void => {
    if (!Pusher.isReady) {
        const index = Pusher.instances.indexOf(socket);
        if (index !== -1) Pusher.instances.splice(index, 1);
        return;
    }

    // ready() sets isReady before iterating over the registry.
    if (!pendingRemoval.size) void Promise.resolve().then(removePendingClients);
    pendingRemoval.add(socket);
};

const removePendingClients = (): void => {
    const batch = pendingRemoval;
    pendingRemoval = new Set<Pusher>();
    const {instances} = Pusher;
    let kept = 0;
    instances.forEach((socket, index) => {
        if (batch.has(socket)) return;
        if (kept !== index) instances[kept] = socket;
        kept++;
    });
    instances.length = kept;

    // connect() can start a runner after disposal inside its connecting notification.
    batch.forEach(socket => socket.disconnect());
};

const trackAdditions = <T>(before: T[]) => {
    const {length} = before;
    const last = before[length - 1];
    return (after: T[]) => {
        // Pusher appends on bind, but unbind replaces the array and can shift the boundary.
        if (!length || after[length - 1] === last) return after.slice(length);
        const existing = new Set(before.slice(0, length));
        return after.filter(binding => !existing.has(binding));
    };
};

const claimedBindings = new WeakSet<object>();

const sentEventPrefix = 'Pusher :  : ["Event sent",';

const redactIncomingLogs = (socket: Pusher): void => {
    const transport = socket.connection.connection?.transport;
    if (!transport) return;
    const {emit} = transport;
    transport.emit = (...args) => {
        const dispatch = () => emit.apply(transport, args);
        if (args[0] !== "message" || !loggingEnabled()) return dispatch();
        const frame = args[1].data;
        // A JSON string can also spell the event name with Unicode escapes.
        if (typeof frame === "string" && !isSensitiveFrame(frame)) return dispatch();
        // The SDK logs the decoded event before any connection or user callbacks run.
        return withEventLog(incomingLogPolicy, dispatch);
    };
};

const redactOutgoingLogs = (socket: Pusher): void => {
    const {send_event: sendEvent} = socket;
    socket.send_event = (...args) => {
        const [event, data, channel] = args;
        const send = () => sendEvent.apply(socket, args);
        if (event !== "pusher:subscribe" && event !== "pusher:signin") return send();
        const redacted = {event, data: event === "pusher:subscribe" ? {channel: data.channel} : {}, channel};
        return withEventLog(
            message => ({
                message: message.startsWith(`${sentEventPrefix}{"event":"${event}",`)
                    ? `${sentEventPrefix}${JSON.stringify(redacted)}]`
                    : message
            }),
            send
        );
    };
};
