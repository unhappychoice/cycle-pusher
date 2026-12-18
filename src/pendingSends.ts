import type {PayloadInput} from "./interfaces";

const MAX_PENDING_SENDS = 1000;

export class PendingSends {
    private queues = new Map<string, SendQueue<PayloadInput>>();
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

    enqueue(payload: PayloadInput): void {
        const {channelName} = payload;
        const queue = this.queues.get(channelName);
        if (queue) queue.push(payload);
        else this.queues.set(channelName, new SendQueue(payload));
        this.count++;
    }

    dequeue(channelName: string): PayloadInput {
        const payload = this.queues.get(channelName)!.dequeue();
        this.count--;
        return payload;
    }

    detach(channelName: string): SendQueue<PayloadInput> | undefined {
        const queue = this.queues.get(channelName);
        this.queues.delete(channelName);
        this.count -= queue?.length ?? 0;
        return queue;
    }

    detachAll(): Map<string, SendQueue<PayloadInput>> {
        const queues = this.queues;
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
