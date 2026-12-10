import {Members, PresenceChannel} from "pusher-js";
import {Member} from "./interfaces";

export const SUBSCRIPTION_SUCCEEDED = "pusher:subscription_succeeded";
export const MEMBER_ADDED = "pusher:member_added";
export const MEMBER_REMOVED = "pusher:member_removed";

export const isMemberEvent = (eventName: string): boolean =>
    eventName === MEMBER_ADDED || eventName === MEMBER_REMOVED;

export const protectMemberRoster = ({members}: PresenceChannel): void => {
    if (typeof members?.addMember !== "function") return;
    // The SDK replaces the backing roster on subscription and reset. Guard each write.
    members.addMember = ({user_id: id, user_info: info}) => {
        const isNew = members.get(id) === null;
        Object.defineProperty(members.members, id, {
            value: info,
            enumerable: true,
            configurable: true,
            writable: true
        });
        if (isNew) members.count++;
        return members.get(id);
    };
};

export const isMember = (data: unknown): data is IncomingMember =>
    data !== null &&
    typeof data === "object" &&
    "id" in data &&
    (typeof data.id === "string" || typeof data.id === "number");

export const toMember = ({id, info}: IncomingMember): Member => ({
    id: String(id),
    info: cloneInfo(info)
});

export const readMemberEntries = ({members}: Members): Member[] =>
    Object.keys(members).map(id => ({id, info: members[id]}));

export const snapshotMembers = (roster: Members): Members =>
    Object.assign(Object.create(Object.getPrototypeOf(roster)), {
        members: cloneInfo(roster.members),
        count: roster.count,
        myID: roster.myID,
        me: cloneInfo(roster.me)
    });

// Pusher sends member info as JSON values and may omit it.
const cloneInfo = (info: any): any => {
    if (info === null || typeof info !== "object") return info;
    if (Array.isArray(info)) return info.map(cloneInfo);

    const copy = {};
    Object.keys(info).forEach(key =>
        Object.defineProperty(copy, key, {
            value: cloneInfo(info[key]),
            enumerable: true,
            configurable: true,
            writable: true
        })
    );
    return copy;
};

type IncomingMember = {id: string | number; info?: Member["info"]};
