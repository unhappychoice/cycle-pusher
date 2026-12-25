import Pusher, {Options} from "pusher-js";

export const createPusherClient = (key: string, options: Options) => {
    const network = Pusher.Runtime?.getNetwork();
    // Pusher registers these callbacks synchronously and leaves them bound on disconnect.
    const events = ["online", "offline"].map(name => ({
        name,
        existing: new Set(network?.callbacks.get(name))
    }));
    const socket = new Pusher(key, options);
    redactOutgoingLogs(socket);
    const connected = () => redactIncomingLogs(socket);
    socket.connection.bind("connected", connected);
    const release = events.map(({name, existing}) =>
        (network?.callbacks.get(name) ?? [])
            .filter(binding => {
                // A nested constructor claims its callbacks before the outer constructor returns.
                if (existing.has(binding) || claimedBindings.has(binding)) return false;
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

const unregisterClient = (socket: Pusher): void => {
    const remove = () => {
        const index = Pusher.instances.indexOf(socket);
        if (index !== -1) Pusher.instances.splice(index, 1);
    };
    if (!Pusher.isReady) return remove();

    // ready() sets isReady before iterating over the registry.
    void Promise.resolve().then(() => {
        remove();
        // connect() can start a runner after disposal inside its connecting notification.
        socket.disconnect();
    });
};

const claimedBindings = new WeakSet<object>();

// The encrypted builds export a subclass, while the logger reads the base class.
const parent = Object.getPrototypeOf(Pusher) as typeof Pusher;
const logger = parent.Runtime ? parent : Pusher;
const sentEventPrefix = 'Pusher :  : ["Event sent",';
const receivedEventPrefix = 'Pusher :  : ["Event recd",';

const sensitiveEvents = [
    "pusher:signin_success",
    "pusher_internal:subscription_succeeded",
    "pusher_internal:member_added"
];

const redactReceivedEvent = (message: string): string => {
    if (!sensitiveEvents.some(event => message.startsWith(`${receivedEventPrefix}{"event":"${event}",`)))
        return message;

    // Only edit the SDK's serialized diagnostic, leaving the dispatched event intact.
    const frame = JSON.parse(message.slice(receivedEventPrefix.length, -1));
    if (frame.event === "pusher:signin_success")
        return `${receivedEventPrefix}${JSON.stringify({event: frame.event, data: {}})}]`;
    delete frame.data?.presence?.hash;
    delete frame.data?.user_info;
    return `${receivedEventPrefix}${JSON.stringify(frame)}]`;
};

const redactIncomingLogs = (socket: Pusher): void => {
    const transport = socket.connection.connection?.transport;
    if (!transport) return;
    const {emit} = transport;
    transport.emit = (...args) => {
        const dispatch = () => emit.apply(transport, args);
        if (args[0] !== "message" || (!logger.log && !logger.logToConsole)) return dispatch();
        const frame = args[1].data;
        // A JSON string can also spell the event name with Unicode escapes.
        if (
            typeof frame === "string" &&
            !sensitiveEvents.some(event => frame.includes(event)) &&
            !frame.includes("\\u")
        )
            return dispatch();
        // The SDK logs the decoded event before any connection or user callbacks run.
        return withEventLog(redactReceivedEvent, dispatch);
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
            message =>
                message.startsWith(`${sentEventPrefix}{"event":"${event}",`)
                    ? `${sentEventPrefix}${JSON.stringify(redacted)}]`
                    : message,
            send
        );
    };
};

const withEventLog = <T>(sanitize: (message: string) => string, run: () => T): T => {
    const {log} = logger;
    if (!log && !logger.logToConsole) return run();

    const forward = (message: string) => {
        if (log) return log.call(logger, message);
        // Pusher.log overrides the SDK's console warning handler for malformed frames.
        if (message.startsWith('Pusher :  : [{"type":"MessageParseError"') && console.warn)
            return console.warn(message);
        return console.log(message);
    };
    const redact = (message: string) => {
        logger.log = log;
        forward(sanitize(message));
    };
    logger.log = redact;
    try {
        return run();
    } finally {
        if (logger.log === redact) logger.log = log;
    }
};
