import Pusher, {Options} from "pusher-js";

export const createPusherClient = (key: string, options: Options) => {
    const network = Pusher.Runtime?.getNetwork();
    // Pusher registers these callbacks synchronously and leaves them bound on disconnect.
    const events = ["online", "offline"].map(name => ({
        name,
        existing: new Set(network?.callbacks.get(name))
    }));
    const socket = new Pusher(key, options);
    redactCredentialLogs(socket);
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
        releaseNetworkCallbacks: () => release.forEach(bindings => bindings.forEach(unbind => unbind()))
    };
};

const claimedBindings = new WeakSet<object>();

const sentEventPrefix = 'Pusher :  : ["Event sent",';

const redactCredentialLogs = (socket: Pusher): void => {
    const {send_event: sendEvent} = socket;
    // The encrypted builds export a subclass, while the logger reads the base class.
    const parent = Object.getPrototypeOf(Pusher) as typeof Pusher;
    const logger = parent.Runtime ? parent : Pusher;
    socket.send_event = (...args) => {
        const [event, data, channel] = args;
        const {log} = logger;
        if ((event !== "pusher:subscribe" && event !== "pusher:signin") || (!log && !logger.logToConsole)) {
            return sendEvent.apply(socket, args);
        }

        // The SDK logs synchronously before encoding and sending the original frame.
        const eventLogPrefix = `${sentEventPrefix}{"event":"${event}",`;
        const forward = log ? (message: string) => log.call(logger, message) : console.log.bind(console);
        const redact = (message: string) => {
            if (!message.startsWith(eventLogPrefix)) return forward(message);
            logger.log = log;
            const redacted = {
                event,
                data: event === "pusher:subscribe" ? {channel: data.channel} : {},
                channel
            };
            forward(`${sentEventPrefix}${JSON.stringify(redacted)}]`);
        };
        logger.log = redact;
        try {
            return sendEvent.apply(socket, args);
        } finally {
            if (logger.log === redact) logger.log = log;
        }
    };
};
