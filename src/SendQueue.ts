import {PayloadInput} from "./interfaces";

export class SendQueue {
    private entries = new Map<number, PayloadInput>();
    private head = 0;
    private tail = 0;

    public get length(): number {
        return this.entries.size;
    }

    public enqueue(payload: PayloadInput): void {
        this.entries.set(this.tail++, payload);
    }

    public dequeue(): PayloadInput {
        const index = this.head++;
        const payload = this.entries.get(index)!;
        this.entries.delete(index);
        return payload;
    }

    public forEach(callback: (payload: PayloadInput) => void): void {
        this.entries.forEach(payload => callback(payload));
    }
}
