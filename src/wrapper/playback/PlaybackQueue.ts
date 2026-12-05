import { PassThrough } from "node:stream";
import { type AbortSignalLike, onAbort } from "./AbortSignalLike";
import { PlaybackCanceledError, PlaybackError } from "./errors";
import { GaplessPlayerChannel } from "./GaplessPlayerChannel";
import type {
    EnqueueOptions,
    EnqueueResult,
    PlaybackJournal,
    PlaybackQueueOptions,
    PlaybackSegmentInput,
    PlayerChannel,
    PlayerChannelFactory,
} from "./types";

interface QueueEntry {
    segment: PlaybackSegmentInput;
    signal: AbortSignalLike | undefined;
    resolve: (result: EnqueueResult) => void;
}

interface PendingPlay {
    promise: Promise<EnqueueResult>;
    resolve: (result: EnqueueResult) => void;
}

/**
 * Serializes customer-service voice replies onto one audio path.
 *
 * Guarantees:
 *  - one sound path, segments played strictly in FIFO order, never overlapping;
 *  - a segment requested again while already queued or playing joins the same
 *    play instead of opening a second player;
 *  - a failed segment is reported to its caller but never stalls the queue;
 *  - segments recorded in the journal (e.g. before a restart) are skipped;
 *  - canceled segments never reach the player.
 */
export class PlaybackQueue {
    private readonly journal: PlaybackJournal | undefined;
    private readonly channelFactory: PlayerChannelFactory;

    private channel: PlayerChannel | undefined;
    private readonly queued: QueueEntry[] = [];
    private readonly pending = new Map<string, PendingPlay>();

    private workerTask: Promise<void> | undefined;
    private closed = false;
    private readonly closeSignal = new AbortController();

    constructor(options: PlaybackQueueOptions = {}) {
        this.journal = options.journal;
        this.channelFactory = options.channel ?? (() => new GaplessPlayerChannel());
    }

    /**
     * Schedules a segment. Concurrent calls with the same segment id share one
     * play and receive the same result.
     */
    enqueue(segment: PlaybackSegmentInput, options: EnqueueOptions = {}): Promise<EnqueueResult> {
        if (this.closed) {
            return Promise.reject(new PlaybackError("The playback queue has been closed."));
        }
        if (options.signal?.aborted) {
            return Promise.resolve({ id: segment.id, outcome: "canceled" });
        }

        const existing = this.pending.get(segment.id);
        if (existing) {
            return existing.promise;
        }

        const pending = this.createPending();
        this.pending.set(segment.id, pending);
        this.queued.push({
            segment,
            signal: options.signal,
            resolve: pending.resolve,
        });

        this.kickWorker();
        return pending.promise;
    }

    /** Number of segments waiting their turn (not currently playing). */
    get size(): number {
        return this.queued.length;
    }

    /** Ids that are queued or currently playing. */
    get activeIds(): string[] {
        return [...this.pending.keys()];
    }

    /**
     * Cancels a segment that has not started playing yet. A segment already
     * going through the player cannot be un-heard; use the enqueue AbortSignal
     * for best-effort interruption of an in-flight segment.
     */
    cancel(segmentId: string): boolean {
        const index = this.queued.findIndex((entry) => entry.segment.id === segmentId);
        if (index === -1) {
            return false;
        }
        const [entry] = this.queued.splice(index, 1);
        this.finish(entry, { id: segmentId, outcome: "canceled" });
        return true;
    }

    /**
     * Drains the queue and releases the player. Pending segments resolve as
     * canceled; the durable journal is left intact.
     */
    async close(): Promise<void> {
        if (this.closed) {
            return;
        }
        this.closed = true;
        // Aborts the in-flight segment's combined signal so the worker can
        // settle it instead of waiting for audio that will never arrive.
        this.closeSignal.abort();

        for (const entry of this.queued.splice(0)) {
            this.destroyPrefetch(entry.segment.audio);
            this.finish(entry, { id: entry.segment.id, outcome: "canceled" });
        }
        // Wait for the worker to settle the interrupted in-flight segment.
        await this.workerTask;
        if (this.channel) {
            await this.channel.close();
            this.channel = undefined;
        }
        await this.journal?.close?.();
    }

    // ------------------------------------------------------------------
    // Worker
    // ------------------------------------------------------------------

    private createPending(): PendingPlay {
        let resolve!: PendingPlay["resolve"];
        const promise = new Promise<EnqueueResult>((res) => {
            resolve = res;
        });
        return { promise, resolve };
    }

    private kickWorker(): void {
        if (!this.workerTask) {
            this.workerTask = this.runWorker().finally(() => {
                this.workerTask = undefined;
            });
        }
    }

    private async runWorker(): Promise<void> {
        try {
            while (!this.closed) {
                const entry = this.queued.shift();
                if (!entry) {
                    break;
                }
                // Fill the *next* segment while the current one is playing so
                // the player never waits for synthesis between segments.
                const upcoming = this.queued[0];
                if (upcoming) {
                    this.prefetch(upcoming);
                }
                await this.processEntry(entry);
            }
        } finally {
            // A segment may have been enqueued while the loop was exiting.
            if (this.queued.length > 0 && !this.closed) {
                this.kickWorker();
            }
        }
    }

    private async processEntry(entry: QueueEntry): Promise<void> {
        const { segment, signal } = entry;

        if (signal?.aborted || this.closed) {
            // Only a cancellation owns the teardown of a buffered source.
            if (segment.audio instanceof PassThrough) {
                segment.audio.destroy();
            }
            this.finish(entry, { id: segment.id, outcome: "canceled" });
            return;
        }

        if (this.journal && (await this.journal.has(segment.id))) {
            // Do not touch `segment.audio` here: when this entry was the
            // prefetch target its PassThrough now carries the *next* segment.
            this.finish(entry, { id: segment.id, outcome: "already-played" });
            return;
        }

        const prefetchError = segment.audio instanceof PassThrough ? segment.audio.errored : undefined;
        if (prefetchError) {
            this.finish(entry, {
                id: segment.id,
                outcome: prefetchError instanceof PlaybackCanceledError ? "canceled" : "failed",
                error: prefetchError,
            });
            return;
        }

        const effectiveSignal = this.combineSignal(signal);
        try {
            const channel = await this.getChannel();
            await channel.write(segment, effectiveSignal);
            await this.journal?.markPlayed(segment.id);
            this.finish(entry, { id: segment.id, outcome: "played" });
        } catch (error) {
            if (error instanceof PlaybackCanceledError || effectiveSignal.aborted) {
                this.finish(entry, { id: segment.id, outcome: "canceled" });
                return;
            }
            // Failure isolation: report this segment, keep serving the rest.
            this.finish(entry, { id: segment.id, outcome: "failed", error });
        }
    }

    private destroyPrefetch(audio: PlaybackSegmentInput["audio"]): void {
        if (audio instanceof PassThrough && !audio.destroyed) {
            audio.destroy();
        }
    }

    /**
     * Starts buffering the next segment while the current segment is still
     * playing, and swaps the queued entry for one whose audio is that buffer.
     * If the segment is canceled or its source fails, the buffer is torn down
     * and the worker reports the outcome without ever touching the player.
     */
    private prefetch(entry: QueueEntry): void {
        if (entry.segment.audio instanceof PassThrough) {
            return;
        }
        const buffer = new PassThrough();
        const done = this.pumpInto(entry, buffer);
        const index = this.queued.indexOf(entry);
        if (index !== -1) {
            this.queued[index] = { ...entry, segment: { id: entry.segment.id, audio: buffer } };
        }
        const detach = onAbort(entry.signal, () =>
            buffer.destroy(new PlaybackCanceledError(`Segment ${entry.segment.id} was canceled`)),
        );
        done.finally(detach);
    }

    private async pumpInto(entry: QueueEntry, buffer: PassThrough): Promise<void> {
        const { segment, signal } = entry;
        try {
            const audio =
                typeof segment.audio === "function"
                    ? await segment.audio(signal ?? this.closeSignal.signal)
                    : segment.audio;
            for await (const chunk of audio) {
                if (signal?.aborted || this.closed) {
                    break;
                }
                if (!buffer.write(chunk)) {
                    await onceDrain(buffer);
                }
            }
            buffer.end();
        } catch (error) {
            if (error instanceof PlaybackCanceledError || signal?.aborted || this.closed) {
                buffer.destroy();
                return;
            }
            buffer.destroy(error instanceof Error ? error : new Error(String(error)));
        }
    }

    private combineSignal(signal: AbortSignalLike | undefined): AbortSignalLike {
        const controller = new AbortController();
        const detachUser = onAbort(signal, () => controller.abort());
        const detachClose = onAbort(this.closeSignal.signal, () => controller.abort());
        if (signal?.aborted || this.closed) {
            controller.abort();
        }
        controller.signal.addEventListener("abort", () => {
            detachUser();
            detachClose();
        });
        return controller.signal;
    }

    private async getChannel(): Promise<PlayerChannel> {
        if (!this.channel) {
            this.channel = await this.channelFactory();
        }
        return this.channel;
    }

    private finish(entry: QueueEntry, result: EnqueueResult): void {
        this.pending.delete(entry.segment.id);
        entry.resolve(result);
    }
}

function onceDrain(stream: PassThrough): Promise<void> {
    return new Promise((resolve, reject) => {
        stream.once("drain", () => resolve());
        stream.once("error", (error) => reject(error));
    });
}
