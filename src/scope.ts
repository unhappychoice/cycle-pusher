import {PayloadInput} from "./interfaces";

const RESERVED_PREFIXES = ["private-encrypted-", "private-", "presence-"];

export const scopeChannelName =
    (scope: string) =>
    (channelName: string): string => {
        const prefix = reservedPrefixOf(channelName);

        const scopedName = `${prefix}${scope}.${channelName.slice(prefix.length)}`;

        if (reservedPrefixOf(scopedName) !== prefix) {
            throw new Error(`Isolation scope "${scope}" changes the channel type of "${channelName}".`);
        }

        return scopedName;
    };

export const scopePayload =
    (scope: string) =>
    (payload: PayloadInput): PayloadInput => ({
        ...payload,
        channelName: scopeChannelName(scope)(payload.channelName)
    });

const reservedPrefixOf = (channelName: string): string =>
    RESERVED_PREFIXES.filter(prefix => channelName.indexOf(prefix) === 0)[0] || "";
