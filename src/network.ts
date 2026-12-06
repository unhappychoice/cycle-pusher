import Pusher, {Options} from "pusher-js";

export const createPusherClient = (key: string, options: Options) => {
    const network = Pusher.Runtime?.getNetwork();
    // Pusher registers these callbacks synchronously and leaves them bound on disconnect.
    const events = ["online", "offline"].map(name => ({
        name,
        existing: new Set(network?.callbacks.get(name))
    }));
    const socket = new Pusher(key, options);
    const release = events.map(({name, existing}) =>
        (network?.callbacks.get(name) ?? [])
            .filter(binding => !existing.has(binding))
            .map(
                ({fn, context}) =>
                    () =>
                        network.unbind(name, fn, context)
            )
    );
    return {
        socket,
        releaseNetworkCallbacks: () => release.forEach(bindings => bindings.forEach(unbind => unbind()))
    };
};
