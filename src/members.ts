import {Members} from "pusher-js";
import {Member} from "./interfaces";

export const SUBSCRIPTION_SUCCEEDED = "pusher:subscription_succeeded";
export const MEMBER_ADDED = "pusher:member_added";
export const MEMBER_REMOVED = "pusher:member_removed";

export const toMembers = (members: Members): Member[] =>
    Object.keys(members.members).map(id => ({ id, info: members.members[id] }));
