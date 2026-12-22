import type {Listener} from "xstream";

export class ListenerCollection<T> {
    private readonly active = new Set<Listener<T>>();
    private cached: readonly Listener<T>[] | undefined;

    public get size(): number {
        return this.active.size;
    }

    public add(listener: Listener<T>): void {
        const size = this.size;
        this.active.add(listener);
        if (this.size !== size) this.cached = undefined;
    }

    public delete(listener: Listener<T>): boolean {
        if (!this.active.delete(listener)) return false;
        this.cached = undefined;
        return true;
    }

    public clear(): void {
        if (!this.size) return;
        this.active.clear();
        this.cached = undefined;
    }

    public snapshot(): readonly Listener<T>[] {
        return (this.cached ??= [...this.active]);
    }
}
