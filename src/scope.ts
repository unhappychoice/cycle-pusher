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

export const scopeChannelName = (scope: string): ((channelName: string) => string) => {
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
    return (payload: PayloadInput): PayloadInput => ({
        ...payload,
        channelName: scoped(payload.channelName)
    });
};

const reservedPrefixOf = (channelName: string): string =>
    RESERVED_PREFIXES.filter(prefix => channelName.indexOf(prefix) === 0)[0] || "";
