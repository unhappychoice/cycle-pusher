import {SendQueue} from "./pendingSends";

const CAPACITY = 1000;
const BATCH_SIZE = 100;

export class SendFailureScheduler<T> {
    private readonly queue = new SendQueue<T>();
    private remaining = BATCH_SIZE;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private reporting = false;
    private batching = false;
    private disposed = false;

    constructor(private readonly deliver: (failure: T) => void) {}

    report(failure: T): void {
        if (this.disposed) return;
        if (this.reporting) {
            this.enqueue(failure);
            return;
        }
        this.guard(() => this.deliver(failure));
    }

    enqueue(failure: T): boolean {
        if (this.disposed || this.queue.length >= CAPACITY) return false;
        if (!this.reporting && !this.batching && !this.queue.length && this.remaining > 0) {
            this.remaining--;
            try {
                this.report(failure);
            } finally {
                if (!this.disposed) this.schedule();
            }
            return true;
        }
        this.queue.push(failure);
        if (this.reporting) {
            // Listener-generated failures must wait until the next turn.
            this.remaining = 0;
            this.schedule();
        } else if (!this.batching) {
            this.flush();
        }
        return true;
    }

    batch(submit: () => void): void {
        const wasBatching = this.batching;
        this.batching = true;
        try {
            submit();
        } finally {
            this.batching = wasBatching;
            if (!this.batching) this.flush();
        }
    }

    guard(notify: () => void): void {
        const wasReporting = this.reporting;
        this.reporting = true;
        try {
            notify();
        } finally {
            this.reporting = wasReporting;
        }
    }

    dispose(): void {
        this.disposed = true;
        clearTimeout(this.timer);
        this.timer = undefined;
        this.queue.clear();
    }

    private flush(): void {
        if (!this.queue.length || this.reporting) return;
        const count = Math.min(this.queue.length, this.remaining);
        this.remaining -= count;
        try {
            for (let index = 0; index < count && this.queue.length; index++) {
                this.report(this.queue.dequeue());
            }
        } finally {
            if (!this.disposed) this.schedule();
        }
    }

    private schedule(): void {
        // Partial batches share the remaining budget until the next turn.
        this.timer ??= setTimeout(() => {
            this.timer = undefined;
            this.remaining = BATCH_SIZE;
            this.flush();
        }, 0);
    }
}
