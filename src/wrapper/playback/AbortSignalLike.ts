/**
 * Structural subset of the global AbortSignal, so queues also accept
 * look-alike signals from other runtimes.
 */
export interface AbortSignalLike {
    readonly aborted: boolean;
    addEventListener(type: "abort", listener: () => void): void;
    removeEventListener(type: "abort", listener: () => void): void;
}

export function isAborted(signal: AbortSignalLike | undefined): boolean {
    return signal?.aborted === true;
}

export function onAbort(signal: AbortSignalLike | undefined, listener: () => void): () => void {
    if (!signal) {
        return () => {};
    }
    signal.addEventListener("abort", listener);
    return () => signal.removeEventListener("abort", listener);
}

export function throwIfAborted(signal: AbortSignalLike | undefined): void {
    if (isAborted(signal)) {
        throw new Error("Aborted");
    }
}
