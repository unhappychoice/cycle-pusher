import Pusher from "pusher-js";

type ChannelAuthorizer = Pusher["config"]["channelAuthorizer"];
const AUTHORIZATION_TIMEOUT_MS = 10_000;

export const withChannelAuthorizationTimeout = (socket: Pusher): ChannelAuthorizer => {
    const {channelAuthorizer} = socket.config;
    return (params, callback) => {
        let settled = false;
        const finish: typeof callback = (error, data) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const {state, socket_id} = socket.connection;
            if (state === "connected" && socket_id === params.socketId) callback(error, data);
        };
        const timer = setTimeout(
            () => finish(new Error("Channel authorization timed out"), null),
            AUTHORIZATION_TIMEOUT_MS
        );
        try {
            channelAuthorizer(params, finish);
        } catch (error) {
            settled = true;
            clearTimeout(timer);
            throw error;
        }
    };
};
