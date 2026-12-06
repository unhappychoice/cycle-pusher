import {Channel} from "pusher-js";

const ACKNOWLEDGEMENT_TIMEOUT_MS = 10_000;
export const SUBSCRIPTION_ERROR = "pusher:subscription_error";

export class SubscriptionAcknowledgements {
    private watched = new WeakSet<Channel>();
    private timers = new Map<Channel, ReturnType<typeof setTimeout>>();

    public watch(channel: Channel): void {
        if (this.watched.has(channel) || typeof channel.authorize !== "function") return;
        this.watched.add(channel);

        let expired = false;
        const authorize = channel.authorize.bind(channel);
        channel.authorize = (socketId, callback) =>
            authorize(socketId, (error, data) => {
                // Encrypted channels also authorize when refreshing their decryption key.
                if (!error && channel.subscriptionPending) {
                    expired = false;
                    this.start(channel, () => {
                        expired = true;
                    });
                }
                callback(error, data);
            });

        const acknowledge = channel.handleSubscriptionSucceededEvent.bind(channel);
        channel.handleSubscriptionSucceededEvent = event => {
            if (expired) return;
            this.stop(channel);
            acknowledge(event);
        };
    }

    public reset(): void {
        this.timers.forEach(timer => clearTimeout(timer));
        this.timers.clear();
    }

    private start(channel: Channel, expire: () => void): void {
        this.stop(channel);
        const timer = setTimeout(() => {
            this.timers.delete(channel);
            const {pusher} = channel;
            if (!channel.subscriptionPending || pusher.channel(channel.name) !== channel) return;

            expire();
            channel.subscriptionPending = false;
            // Keep the registered channel and its listeners for the next selector.
            channel.unsubscribe();
            channel.emit(SUBSCRIPTION_ERROR, {
                type: "SubscriptionError",
                error: "Channel subscription acknowledgement timed out"
            });
        }, ACKNOWLEDGEMENT_TIMEOUT_MS);
        this.timers.set(channel, timer);
    }

    private stop(channel: Channel): void {
        clearTimeout(this.timers.get(channel));
        this.timers.delete(channel);
    }
}
