export class PlaybackError extends Error {
    public readonly cause?: unknown;

    constructor(message: string, cause?: unknown) {
        super(cause instanceof Error && message ? `${message}: ${cause.message}` : message);
        this.name = "PlaybackError";
        this.cause = cause;
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

export class PlaybackCanceledError extends PlaybackError {
    constructor(message = "Playback was canceled") {
        super(message);
        this.name = "PlaybackCanceledError";
        Object.setPrototypeOf(this, new.target.prototype);
    }
}
