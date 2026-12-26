import type {Listener} from "xstream";

export class ListenerCollection<T, L extends Listener<T> = Listener<T>> {
    private readonly active = new Set<L>();
    private cached: readonly L[] | undefined;

    public get size(): number {
        return this.active.size;
    }

    public add(listener: L): void {
        const size = this.size;
        this.active.add(listener);
        if (this.size !== size) this.cached = undefined;
    }

    public delete(listener: L): boolean {
        if (!this.active.delete(listener)) return false;
        this.cached = undefined;
        return true;
    }

    public clear(): void {
        if (!this.size) return;
        this.active.clear();
        this.cached = undefined;
    }

    public snapshot(): readonly L[] {
        return (this.cached ??= [...this.active]);
    }
}
