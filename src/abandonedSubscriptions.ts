import Pusher, {Channel} from "pusher-js";

export const SUBSCRIPTION_ERROR = "pusher:subscription_error";
const MAX_CANCELLED_CHANNELS = 32;

interface Cancellation {
    onError: () => void;
    restart?: () => void;
}

export class AbandonedSubscriptions {
    private readonly cancelled = new Map<Channel, Cancellation>();

    constructor(
        private readonly pusher: Pusher,
        private readonly rotateConnection: (transport: Pusher["connection"]["connection"]) => void
    ) {}

    public cancel(channel: Channel): void {
        if (!this.cancelled.has(channel)) {
            const onError = () => {
                if (this.cancelled.get(channel)?.onError === onError) this.remove(channel);
            };
            this.cancelled.set(channel, {onError});
            channel.bind(SUBSCRIPTION_ERROR, onError);
        }
        const transport = this.pusher.connection.connection;
        this.pusher.unsubscribe(channel.name);
        if (this.cancelled.size >= MAX_CANCELLED_CHANNELS && this.pusher.connection.state === "connected") {
            // Acknowledgements carry only a channel name. Rotate once for the whole batch.
            this.rotateConnection(transport);
        }
    }

    public deferIfCancelled(channel: Channel, restart: () => void): boolean {
        if (!channel.subscriptionCancelled) return false;
        const cancellation = this.cancelled.get(channel);
        if (cancellation) cancellation.restart = restart;
        return true;
    }

    public reinstate(channel: Channel): void {
        if (!channel.subscriptionCancelled) return;
        channel.reinstateSubscription();
        const cancellation = this.release(channel);
        if (channel.subscriptionPending) cancellation?.restart?.();
    }

    public acknowledge(channel: Channel): boolean {
        this.release(channel);
        // Pusher unsubscribes cancelled channels by name when handling a late acknowledgement.
        return !channel.subscriptionCancelled || this.isCurrent(channel);
    }

    public clearDeadlines(): void {
        this.cancelled.forEach(cancellation => delete cancellation.restart);
    }

    public reset(): void {
        // Pusher resets pending subscriptions before these connection callbacks run.
        this.cancelled.forEach((_, channel) => this.remove(channel));
    }

    public dispose(): void {
        this.cancelled.forEach((_, channel) => this.release(channel));
    }

    private release(channel: Channel): Cancellation | undefined {
        const cancellation = this.cancelled.get(channel);
        if (cancellation) {
            this.cancelled.delete(channel);
            channel.unbind(SUBSCRIPTION_ERROR, cancellation.onError);
        }
        return cancellation;
    }

    private remove(channel: Channel): void {
        this.release(channel);
        if (channel.subscriptionCancelled && this.isCurrent(channel)) this.pusher.unsubscribe(channel.name);
    }

    private isCurrent(channel: Channel): boolean {
        return this.pusher.channel(channel.name) === channel;
    }
}
