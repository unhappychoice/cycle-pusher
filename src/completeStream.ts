import {InternalListener, Stream} from "xstream";

export function completeStream<T>(
    stream: Stream<T>,
    listeners: InternalListener<T>[],
    debug: InternalListener<T> | false
): void {
    const snapshot = listeners.slice();
    if (debug) snapshot.unshift(debug);
    stream._x();

    const errors: unknown[] = [];
    for (const listener of snapshot) {
        try {
            listener._c();
        } catch (error) {
            errors.push(error);
        }
    }
    if (errors.length) throw errors[0];
}
