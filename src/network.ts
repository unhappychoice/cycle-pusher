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

const claimedBindings = new WeakSet<object>();

// The encrypted builds export a subclass, while the logger reads the base class.
const parent = Object.getPrototypeOf(Pusher) as typeof Pusher;
const logger = parent.Runtime ? parent : Pusher;
const sentEventPrefix = 'Pusher :  : ["Event sent",';
const receivedEventPrefix = 'Pusher :  : ["Event recd",';

const parseErrorPrefix = 'Pusher :  : [{"type":"MessageParseError"';
const userDataErrorPrefixes = [
    'Pusher :  : ["Failed parsing user data after signin: ',
    `Pusher :  : ["user_data doesn't contain an id. user_data: `
];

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

const containsSensitiveEvent = (frame: string): boolean =>
    sensitiveEvents.some(event => frame.includes(event));

const isSensitiveFrame = (frame: string): boolean =>
    containsSensitiveEvent(frame) ||
    (frame.includes("\\u") &&
        containsSensitiveEvent(
            frame.replace(/\\u([0-9a-f]{4})/gi, (_, code) => String.fromCharCode(parseInt(code, 16)))
        ));

const redactIncomingLogs = (socket: Pusher): void => {
    const transport = socket.connection.connection?.transport;
    if (!transport) return;
    const {emit} = transport;
    transport.emit = (...args) => {
        const dispatch = () => emit.apply(transport, args);
        if (args[0] !== "message" || (!logger.log && !logger.logToConsole)) return dispatch();
        const frame = args[1].data;
        // A JSON string can also spell the event name with Unicode escapes.
        if (typeof frame === "string" && !isSensitiveFrame(frame)) return dispatch();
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

    const forward = (message: string, level: "log" | "warn" | "error" = "log") => {
        if (log) return log.call(logger, message);
        if (level === "error" && console.error) return console.error(message);
        if (level !== "log" && console.warn) return console.warn(message);
        return console.log(message);
    };
    const redact = (message: string) => {
        logger.log = log;
        const incoming = sanitize === redactReceivedEvent;
        if (incoming && message.startsWith(parseErrorPrefix)) return forward(`${parseErrorPrefix}}]`, "warn");
        const errorPrefix = incoming && userDataErrorPrefixes.find(value => message.startsWith(value));
        if (errorPrefix) return forward(`${errorPrefix}[redacted]"]`, "error");

        forward(sanitize(message));
        // The SDK parses user_data synchronously after logging the received sign-in event.
        if (
            incoming &&
            message.startsWith(`${receivedEventPrefix}{"event":"pusher:signin_success",`) &&
            logger.log === log
        )
            logger.log = redact;
    };
    logger.log = redact;
    try {
        return run();
    } finally {
        if (logger.log === redact) logger.log = log;
    }
};
