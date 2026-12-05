import type { AbortSignalLike } from "./AbortSignalLike";

/**
 * Any object that can be iterated into audio bytes, or a factory returning one.
 *
 * Factories are preferred: a segment may need to be re-read (for example when
 * the shared player is restarted after crashing), and a one-shot async
 * iterable cannot be consumed twice.
 */
export type AudioSource =
    | AsyncIterable<Uint8Array>
    | ((signal: AbortSignalLike) => AsyncIterable<Uint8Array> | Promise<AsyncIterable<Uint8Array>>);

/**
 * One synthesized piece of a customer-service voice reply.
 */
export interface PlaybackSegmentInput {
    /** Stable identifier of the segment, used for de-duplication and the journal. */
    id: string;
    audio: AudioSource;
}

/**
 * The single audio path used by a {@link PlaybackQueue}.
 *
 * Implementations guarantee that segments handed to {@link write} are played
 * strictly one at a time, in call order, with no overlap.
 */
export interface PlayerChannel {
    /**
     * Plays one segment end to end. Resolves once every byte has been handed
     * to the player, rejects when the segment or the player fails.
     */
    write(segment: PlaybackSegmentInput, signal: AbortSignalLike): Promise<void>;
    /** Stops the player and releases its process. */
    close(): Promise<void>;
}

export type PlayerChannelFactory = () => PlayerChannel | Promise<PlayerChannel>;

/**
 * Durable record of which segments have already been played.
 *
 * Implementations must be crash-safe: a process killed mid-write may lose the
 * last record only, never the whole journal.
 */
export interface PlaybackJournal {
    /** Returns true when the segment was recorded as played before. */
    has(segmentId: string): Promise<boolean>;
    /** Persists the segment as played; no-op when it is already recorded. */
    markPlayed(segmentId: string): Promise<void>;
    /** Closes any underlying handle. */
    close?(): Promise<void>;
}

export interface PlaybackQueueOptions {
    /**
     * Durable journal. When omitted the queue keeps the record in memory only,
     * so a restart cannot skip previously played segments.
     */
    journal?: PlaybackJournal;
    /**
     * Single audio path. Defaults to one long-lived ffplay process that every
     * segment is piped into in order.
     */
    channel?: PlayerChannelFactory;
}

export interface EnqueueOptions {
    /** Aborting this signal removes the segment before it makes any sound. */
    signal?: AbortSignalLike;
}

export type EnqueueOutcome = "played" | "already-played" | "canceled" | "failed";

export interface EnqueueResult {
    id: string;
    outcome: EnqueueOutcome;
    /** Present only when {@link EnqueueResult.outcome} is "failed". */
    error?: unknown;
}
