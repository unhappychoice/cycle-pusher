import type {Listener} from "xstream";

export class SnapshotSet<T> {
    private readonly active = new Set<T>();
    private cached: readonly T[] | undefined;

    public get size(): number {
        return this.active.size;
    }

    public add(listener: T): void {
        const size = this.size;
        this.active.add(listener);
        if (this.size !== size) this.cached = undefined;
    }

    public delete(listener: T): boolean {
        if (!this.active.delete(listener)) return false;
        this.cached = undefined;
        return true;
    }

    public clear(): void {
        if (!this.size) return;
        this.active.clear();
        this.cached = undefined;
    }

    public snapshot(): readonly T[] {
        return (this.cached ??= [...this.active]);
    }
}

export class ListenerCollection<T> extends SnapshotSet<Listener<T>> {}
