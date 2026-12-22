import type Pusher from "pusher-js";

type AuthorizationCallback = Parameters<Pusher["config"]["channelAuthorizer"]>[1];
export type TrackRequest = (cancel: () => void) => () => void;

const MAX_REFRESH_WAITERS = 256;
const REFRESH_BATCH_SIZE = 32;

export class KeyRefresh {
    private readonly callbacks: AuthorizationCallback[] = [];
    private batchBudget = REFRESH_BATCH_SIZE;
    private cancelRequest?: () => void;
    private batchTimer?: ReturnType<typeof setTimeout>;
    private state: "idle" | "active" | "closed" = "idle";

    constructor(
        readonly socketId: string,
        private readonly authorize: (callback: AuthorizationCallback, track: TrackRequest) => void,
        private readonly isCurrent: () => boolean,
        private readonly release: () => void
    ) {}

    public enqueue(callback: AuthorizationCallback): void {
        if (this.state === "closed" || this.callbacks.length >= MAX_REFRESH_WAITERS) return;
        this.callbacks.push(callback);
        if (this.state === "idle") {
            this.state = "active";
            this.start();
        }
    }

    public cancel = (): void => {
        if (this.state === "closed") return;
        this.state = "closed";
        this.callbacks.length = 0;
        clearTimeout(this.batchTimer);
        this.release();
        this.cancelRequest?.();
    };

    private start(): void {
        this.authorize(this.deliver, cancel => {
            this.cancelRequest = cancel;
            return () => {
                delete this.cancelRequest;
            };
        });
    }

    private deliver: AuthorizationCallback = (error, data) => {
        // Waiters arriving during delivery need a newer key.
        let remaining = this.callbacks.length;
        const drain = () => {
            const count = Math.min(remaining, this.batchBudget);
            for (let index = 0; index < count; index++) {
                if (this.state === "closed" || !this.isCurrent()) return this.cancel();
                deliverRefresh(this.callbacks.shift()!, error, data);
            }
            if (this.state === "closed" || !this.isCurrent()) return this.cancel();
            remaining -= count;
            this.batchBudget -= count;
            if (!this.callbacks.length) return this.cancel();
            if (this.batchBudget > 0) return this.start();
            this.batchTimer = setTimeout(() => {
                this.batchBudget = REFRESH_BATCH_SIZE;
                drain();
            }, 0);
        };
        drain();
    };
}

const deliverRefresh = (
    waiter: AuthorizationCallback,
    error: Error | null,
    data: Parameters<AuthorizationCallback>[1]
): void => {
    try {
        // Each encrypted authorize callback consumes shared_secret.
        waiter(error, data && {...data});
    } catch (cause) {
        console.error("Pusher encrypted channel refresh callback threw", cause);
    }
};
