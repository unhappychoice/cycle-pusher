import type {PayloadInput} from "./interfaces";

const MAX_PENDING_SENDS = 1000;

export class PendingSends {
    private queues = new Map<string, PendingSendQueue>();
    private deferred = new Map<string, PendingSendQueue>();
    private generation = 0;
    private count = 0;

    get full(): boolean {
        return this.count >= MAX_PENDING_SENDS;
    }

    has(channelName: string): boolean {
        return this.queues.has(channelName);
    }

    forEachChannel(callback: (channelName: string) => void): void {
        this.queues.forEach((_queue, channelName) => callback(channelName));
    }

    get(channelName: string): Pick<SendQueue<PayloadInput>, "length"> | undefined {
        return this.queues.get(channelName);
    }

    armDeadline(channelName: string, delay: number, onExpire: () => void): void {
        const queue = this.queues.get(channelName);
        if (!queue || queue.deadline !== undefined) return;

        const timer = setTimeout(() => {
            if (this.queues.get(channelName) !== queue || queue.deadline !== timer) return;
            queue.deadline = undefined;
            onExpire();
        }, delay);
        queue.deadline = timer;
    }

    suspendDeadline(channelName: string): void {
        this.queues.get(channelName)?.suspendDeadline();
    }

    suspendDeadlines(): void {
        this.queues.forEach(queue => queue.suspendDeadline());
    }

    isDeferred(channelName: string): boolean {
        return this.deferred.has(channelName);
    }

    defer(channelName: string): void {
        const queue = this.queues.get(channelName)!;
        queue.deferredGeneration = this.generation;
        this.deferred.set(channelName, queue);
    }

    *resumeDeferred(): IterableIterator<string> {
        const generation = ++this.generation;
        for (const [channelName, queue] of this.deferred) {
            // A live Map iterator also sees queues appended during this drain.
            if (queue.deferredGeneration >= generation) break;
            this.deferred.delete(channelName);
            if (this.queues.get(channelName) === queue) yield channelName;
        }
    }

    enqueue(payload: PayloadInput): void {
        const {channelName} = payload;
        const queue = this.queues.get(channelName);
        if (queue) queue.push(payload);
        else this.queues.set(channelName, new PendingSendQueue(payload));
        this.count++;
    }

    release(channelName: string): void {
        const queue = this.queues.get(channelName);
        if (queue) queue.released = queue.length;
    }

    dequeue(channelName: string): {payload: PayloadInput; retain: boolean} {
        const queue = this.queues.get(channelName)!;
        const retain = queue.released === 0;
        if (!retain) queue.released--;
        this.count--;
        return {payload: queue.dequeue(), retain};
    }

    detach(channelName: string): SendQueue<PayloadInput> | undefined {
        const queue = this.queues.get(channelName);
        queue?.suspendDeadline();
        this.deferred.delete(channelName);
        this.queues.delete(channelName);
        this.count -= queue?.length ?? 0;
        return queue;
    }

    detachAll(): Map<string, SendQueue<PayloadInput>> {
        this.suspendDeadlines();
        const queues = this.queues;
        this.deferred.clear();
        this.queues = new Map();
        this.count = 0;
        return queues;
    }
}

export class SendQueue<T> {
    private entries = new Map<number, T>();
    private head = 0;
    private tail = 0;

    constructor(...entries: T[]) {
        entries.forEach(entry => this.push(entry));
    }

    get length(): number {
        return this.entries.size;
    }

    push(payload: T): void {
        this.entries.set(this.tail++, payload);
    }

    dequeue(): T {
        const index = this.head++;
        const payload = this.entries.get(index)!;
        this.entries.delete(index);
        return payload;
    }

    clear(): void {
        this.entries.clear();
        this.head = this.tail = 0;
    }
}

class PendingSendQueue extends SendQueue<PayloadInput> {
    deferredGeneration = 0;
    released = 0;
    deadline: ReturnType<typeof setTimeout> | undefined;

    suspendDeadline(): void {
        clearTimeout(this.deadline);
        this.deadline = undefined;
    }
}
