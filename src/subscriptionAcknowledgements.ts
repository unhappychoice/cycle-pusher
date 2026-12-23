import {Channel} from "pusher-js";

const ACKNOWLEDGEMENT_TIMEOUT_MS = 10_000;
export const SUBSCRIPTION_ERROR = "pusher:subscription_error";

export class SubscriptionAcknowledgements {
    private watched = new WeakSet<Channel>();
    private timers = new Map<Channel, ReturnType<typeof setTimeout>>();
    private expiredWhileCancelled = new WeakSet<Channel>();
    private recovered = new WeakSet<Channel>();
    private expired = new WeakMap<Channel, "pending" | "acknowledged">();

    constructor(
        private expire: (channel: Channel, reconnect: boolean) => void,
        private onAcknowledged: (channel: Channel) => void,
        private onAttempt: (channel: Channel) => boolean
    ) {}

    public watch(channel: Channel): void {
        if (this.watched.has(channel) || typeof channel.authorize !== "function") return;
        this.watched.add(channel);

        const authorize = channel.authorize.bind(channel);
        channel.authorize = (socketId, callback) => {
            // Expired attempts stay pending for cleanup, so a key refresh can look like a new attempt.
            if (this.isExpired(channel)) return;
            if (channel.subscriptionPending && !this.onAttempt(channel)) return;
            authorize(socketId, (error, data) => {
                // Encrypted channels also authorize when refreshing their decryption key.
                if (!error && channel.subscriptionPending) this.start(channel);
                callback(error, data);
            });
        };

        const acknowledge = channel.handleSubscriptionSucceededEvent.bind(channel);
        channel.handleSubscriptionSucceededEvent = event => {
            if (this.isExpired(channel) && !channel.subscriptionCancelled) {
                this.expired.set(channel, "acknowledged");
                return;
            }
            this.stop(channel);
            this.recovered.delete(channel);
            this.onAcknowledged(channel);
            acknowledge(event);
        };
    }

    public isExpired(channel: Channel): boolean {
        return this.expired.has(channel);
    }

    public prepareForUnsubscribe(channel: Channel): void {
        if (this.expired.get(channel) !== "acknowledged") return;
        // Expose the server subscription to Pusher only when it needs to send the unsubscribe frame.
        channel.subscriptionPending = false;
        channel.subscribed = true;
    }

    public resume(channel: Channel): void {
        if (this.expiredWhileCancelled.delete(channel) && channel.subscriptionPending) this.start(channel);
    }

    public reset(): void {
        this.timers.forEach(timer => clearTimeout(timer));
        this.timers.clear();
        this.expiredWhileCancelled = new WeakSet<Channel>();
        this.expired = new WeakMap();
    }

    private start(channel: Channel): void {
        this.stop(channel);
        const timer = setTimeout(() => {
            this.timers.delete(channel);
            const {pusher} = channel;
            if (!channel.subscriptionPending || pusher.channel(channel.name) !== channel) return;

            if (channel.subscriptionCancelled) {
                // Keep the pending channel registered so Pusher can handle a late acknowledgement.
                this.expiredWhileCancelled.add(channel);
                return;
            }
            const reconnect = !this.recovered.has(channel);
            if (reconnect) {
                // The expired timer was already removed. Active timers identify the other attempts.
                this.recovered.add(channel);
                pusher.allChannels().forEach(pending => {
                    if (
                        this.timers.has(pending) &&
                        pending.subscriptionPending &&
                        !pending.subscriptionCancelled
                    )
                        this.recovered.add(pending);
                });
            } else {
                // Keep Pusher's pending attempt in place until the socket changes.
                this.expired.set(channel, "pending");
            }
            this.expire(channel, reconnect);
        }, ACKNOWLEDGEMENT_TIMEOUT_MS);
        this.timers.set(channel, timer);
    }

    private stop(channel: Channel): void {
        clearTimeout(this.timers.get(channel));
        this.timers.delete(channel);
        this.expiredWhileCancelled.delete(channel);
    }
}
