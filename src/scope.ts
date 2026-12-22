import {PayloadInput} from "./interfaces";

const RESERVED_PREFIXES = [
    "private-encrypted-cache-",
    "private-encrypted-",
    "private-cache-",
    "private-",
    "presence-cache-",
    "presence-",
    "cache-"
];
// An enumerable symbol carries the generated name through object spread.
const scopedPayloadName = Symbol("scopedPayloadName");
type ScopedPayload = PayloadInput & {[scopedPayloadName]?: string};

export const scopeChannelName = (scope: string): ((channelName: string) => string) => {
    if (typeof scope !== "string") {
        throw new TypeError("Pusher isolation scopes must be strings.");
    }

    if (scope.indexOf(".") !== -1) {
        throw new Error("Pusher isolation scopes must not contain dots.");
    }

    return channelName => {
        const prefix = reservedPrefixOf(channelName);
        const scopedName = `${prefix}${scope}.${channelName.slice(prefix.length)}`;

        if (reservedPrefixOf(scopedName) !== prefix) {
            throw new Error(`Isolation scope "${scope}" changes the channel type of "${channelName}".`);
        }

        return scopedName;
    };
};

export const scopePayload = (scope: string) => {
    const scoped = scopeChannelName(scope);
    return (payload: ScopedPayload): PayloadInput => {
        const {channelName} = payload;
        if (payload[scopedPayloadName] !== channelName) {
            validateBaseChannelName(channelName);
        }
        const scopedName = scoped(channelName);
        const result = {
            channelName: scopedName,
            eventName: payload.eventName,
            data: payload.data,
            [scopedPayloadName]: scopedName
        };
        return result;
    };
};

export const validateBaseChannelName = (channelName: string): void => {
    if (channelName.includes(".")) {
        throw new Error("Pusher isolation base channel names must not contain dots.");
    }
};

const reservedPrefixOf = (channelName: string): string =>
    RESERVED_PREFIXES.find(prefix => channelName.startsWith(prefix)) || "";
