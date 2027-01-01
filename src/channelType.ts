const PRIVATE = "private-";
const ENCRYPTED = `${PRIVATE}encrypted-`;
const PRESENCE = "presence-";
const CACHE = "cache-";

const RESERVED_PREFIXES = [
    `${ENCRYPTED}${CACHE}`,
    ENCRYPTED,
    `${PRIVATE}${CACHE}`,
    PRIVATE,
    `${PRESENCE}${CACHE}`,
    PRESENCE,
    CACHE
];

export const reservedPrefixOf = (channelName: string): string =>
    RESERVED_PREFIXES.find(prefix => channelName.startsWith(prefix)) || "";

export const isEncryptedChannel = (channelName: string): boolean => channelName.startsWith(ENCRYPTED);

export const isPresenceChannel = (channelName: string): boolean => channelName.startsWith(PRESENCE);

export const isPublicChannel = (channelName: string): boolean =>
    !channelName.startsWith(PRIVATE) && !isPresenceChannel(channelName);
