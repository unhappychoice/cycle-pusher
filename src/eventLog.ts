import Pusher from "pusher-js";

export interface LogDecision {
    message: string;
    level?: "log" | "warn" | "error";
    interceptNext?: boolean;
}

// The encrypted builds export a subclass, while the logger reads the base class.
const parent = Object.getPrototypeOf(Pusher) as typeof Pusher;
const logger = parent.Runtime ? parent : Pusher;

export const loggingEnabled = (): boolean => Boolean(logger.log || logger.logToConsole);

export const withEventLog = <T>(policy: (message: string) => LogDecision, run: () => T): T => {
    const {log} = logger;
    if (!loggingEnabled()) return run();

    const forward = (message: string, level: "log" | "warn" | "error" = "log") => {
        if (log) return log.call(logger, message);
        if (level === "error" && console.error) return console.error(message);
        if (level !== "log" && console.warn) return console.warn(message);
        return console.log(message);
    };
    const redact = (message: string) => {
        logger.log = log;
        const decision = policy(message);
        forward(decision.message, decision.level);
        if (decision.interceptNext && logger.log === log) logger.log = redact;
    };
    logger.log = redact;
    try {
        return run();
    } finally {
        if (logger.log === redact) logger.log = log;
    }
};
