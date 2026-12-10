import {Channel} from "pusher-js";

const ACKNOWLEDGEMENT_TIMEOUT_MS = 10_000;
export const SUBSCRIPTION_ERROR = "pusher:subscription_error";

export class SubscriptionAcknowledgements {
    private watched = new WeakSet<Channel>();
    private timers = new Map<Channel, ReturnType<typeof setTimeout>>();
    private expiredWhileCancelled = new WeakSet<Channel>();

    constructor(
        private expire: (channel: Channel) => void,
        private onAcknowledged: (channel: Channel) => void
    ) {}

    public watch(channel: Channel): void {
        if (this.watched.has(channel) || typeof channel.authorize !== "function") return;
        this.watched.add(channel);

        const authorize = channel.authorize.bind(channel);
        channel.authorize = (socketId, callback) =>
            authorize(socketId, (error, data) => {
                // Encrypted channels also authorize when refreshing their decryption key.
                if (!error && channel.subscriptionPending) this.start(channel);
                callback(error, data);
            });

        const acknowledge = channel.handleSubscriptionSucceededEvent.bind(channel);
        channel.handleSubscriptionSucceededEvent = event => {
            this.stop(channel);
            this.onAcknowledged(channel);
            acknowledge(event);
        };
    }

    public resume(channel: Channel): void {
        if (this.expiredWhileCancelled.delete(channel) && channel.subscriptionPending) this.start(channel);
    }

    public reset(): void {
        this.timers.forEach(timer => clearTimeout(timer));
        this.timers.clear();
        this.expiredWhileCancelled = new WeakSet<Channel>();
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
            this.expire(channel);
        }, ACKNOWLEDGEMENT_TIMEOUT_MS);
        this.timers.set(channel, timer);
    }

    private stop(channel: Channel): void {
        clearTimeout(this.timers.get(channel));
        this.timers.delete(channel);
        this.expiredWhileCancelled.delete(channel);
    }
}
