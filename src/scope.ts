import {PayloadInput} from "./interfaces";

const RESERVED_PREFIXES = ["private-encrypted-", "private-", "presence-"];

export const scopeChannelName = (scope: string): ((channelName: string) => string) => {
    if (scope.indexOf(".") !== -1) {
        throw new Error("Pusher isolation scopes must not contain dots.");
    }

    return channelName => {
        const prefix = reservedPrefixOf(channelName);
        return `${prefix}${scope}.${channelName.slice(prefix.length)}`;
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
