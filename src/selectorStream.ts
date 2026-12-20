import {MemoryStream, Stream} from "xstream";

// Each operator has its own deferred stop. Keep its producer and memory semantics
// while ensuring xstream tears it down when completion arrives without listeners.
export function selectorStream<T>(stream: Stream<T>): Stream<T> {
    return stream instanceof MemoryStream
        ? new SelectorMemoryStream(stream._prod)
        : new SelectorStream(stream._prod);
}

class SelectorStream<T> extends Stream<T> {
    private readonly idle = this._stopID;

    public override _c(): void {
        if (this._stopID !== this.idle) this.addListener({});
        super._c();
    }
}

class SelectorMemoryStream<T> extends MemoryStream<T> {
    private readonly idle = this._stopID;

    public override _c(): void {
        if (this._stopID !== this.idle) this.addListener({});
        super._c();
    }
}
