import {InternalListener, NO, Stream} from "xstream";

export function completeStream<T>(
    stream: Stream<T>,
    listeners: InternalListener<T>[],
    debug: InternalListener<T> | false,
    stopID: unknown
): void {
    const snapshot = listeners.slice();
    if (debug) snapshot.unshift(debug);
    // xstream skips teardown without listeners. Adding one cancels a pending stop
    // without starting an idle producer.
    if (stopID !== NO) stream.addListener({});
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
