import type {LogDecision} from "./eventLog";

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

export const incomingLogPolicy = (message: string): LogDecision => {
    if (message.startsWith(parseErrorPrefix)) return {message: `${parseErrorPrefix}}]`, level: "warn"};
    const errorPrefix = userDataErrorPrefixes.find(value => message.startsWith(value));
    if (errorPrefix) return {message: `${errorPrefix}[redacted]"]`, level: "error"};

    if (!sensitiveEvents.some(event => message.startsWith(`${receivedEventPrefix}{"event":"${event}",`)))
        return {message};

    // Only edit the SDK's serialized diagnostic, leaving the dispatched event intact.
    const frame = JSON.parse(message.slice(receivedEventPrefix.length, -1));
    if (frame.event === "pusher:signin_success")
        return {
            message: `${receivedEventPrefix}${JSON.stringify({event: frame.event, data: {}})}]`,
            // The SDK parses user_data synchronously after logging the received sign-in event.
            interceptNext: true
        };
    delete frame.data?.presence?.hash;
    delete frame.data?.user_info;
    return {message: `${receivedEventPrefix}${JSON.stringify(frame)}]`};
};

const containsSensitiveEvent = (frame: string): boolean =>
    sensitiveEvents.some(event => frame.includes(event));

export const isSensitiveFrame = (frame: string): boolean =>
    containsSensitiveEvent(frame) ||
    (frame.includes("\\u") &&
        containsSensitiveEvent(
            frame.replace(/\\u([0-9a-f]{4})/gi, (_, code) => String.fromCharCode(parseInt(code, 16)))
        ));
