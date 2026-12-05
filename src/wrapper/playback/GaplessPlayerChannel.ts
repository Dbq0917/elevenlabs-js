import { type ChildProcessByStdio, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { isNode } from "../utils";
import { type AbortSignalLike, onAbort } from "./AbortSignalLike";
import { PlaybackCanceledError, PlaybackError } from "./errors";
import type { AudioSource, PlaybackSegmentInput, PlayerChannel } from "./types";

export interface GaplessPlayerOptions {
    /** Player binary. Defaults to ffplay. */
    command?: string;
    /** Arguments for the player; it must read audio from stdin. */
    args?: string[];
    /** Overrides process spawning (tests). */
    spawnFn?: PlayerSpawn;
    /**
     * How long to wait for the player to flush the final bytes on close
     * before the process is force-killed. Defaults to 1000 ms.
     */
    closeTimeoutMs?: number;
}

// No -autoexit: the player must stay alive between segments so the next
// segment can be written into the same process without a startup gap.
const DEFAULT_ARGS = ["-nodisp", "-loglevel", "quiet", "-"];
const DEFAULT_CLOSE_TIMEOUT_MS = 1000;

export type PlayerProcess = ChildProcessByStdio<Writable, null, Readable>;
export type PlayerSpawn = (
    command: string,
    args: string[],
    options: { stdio: ["pipe", "ignore", "pipe"] },
) => PlayerProcess;

/**
 * A single audio path backed by one long-lived player process.
 *
 * Every segment is piped, in order, into that process's stdin. Because there
 * is never more than one player, two segments cannot overlap or silence each
 * other, and there is no startup gap between consecutive segments. If the
 * player dies on its own it is restarted for the next segment; the segment
 * that was in flight fails on its own and never blocks the queue.
 */
export class GaplessPlayerChannel implements PlayerChannel {
    private readonly command: string;
    private readonly args: string[];
    private readonly spawnFn: PlayerSpawn;
    private readonly closeTimeoutMs: number;

    private player: PlayerProcess | undefined;
    private playerFailure: Error | undefined;
    private writeChain: Promise<void> = Promise.resolve();
    private closed = false;
    private shuttingDown = false;

    constructor(options: GaplessPlayerOptions = {}) {
        if (!isNode()) {
            throw new PlaybackError("The playback queue is only available in a Node.js environment.");
        }
        this.command = options.command ?? "ffplay";
        this.args = options.args ?? DEFAULT_ARGS;
        this.spawnFn = options.spawnFn ?? spawn;
        this.closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
    }

    write(segment: PlaybackSegmentInput, signal: AbortSignalLike): Promise<void> {
        if (this.closed) {
            return Promise.reject(new PlaybackError("The playback channel has been closed."));
        }
        // Serialize writes: one segment fully drains before the next starts,
        // preserving order on the single audio path.
        const run = this.writeChain.then(() => this.playOne(segment, signal));
        this.writeChain = run.then(
            () => undefined,
            () => undefined,
        );
        return run;
    }

    async close(): Promise<void> {
        if (this.closed) {
            return;
        }
        this.closed = true;
        await this.writeChain.catch(() => undefined);
        const player = this.player;
        this.player = undefined;
        if (!player) {
            return;
        }
        this.shuttingDown = true;
        // Signal end-of-input and let the player drain what it has received
        // instead of killing it mid-buffer, which would drop the tail audio.
        await new Promise<void>((resolve) => {
            let done = false;
            const finish = () => {
                if (done) {
                    return;
                }
                done = true;
                clearTimeout(safety);
                resolve();
            };
            // The persistent player does not exit at EOF, so we kill it once
            // stdin has fully flushed. The timeout only guards a player that
            // has already died or a stdin that never finishes.
            const safety = setTimeout(() => {
                player.kill();
                finish();
            }, this.closeTimeoutMs);
            player.once("close", finish);
            player.stdin.end(() => {
                player.kill();
            });
        });
    }

    private async playOne(segment: PlaybackSegmentInput, signal: AbortSignalLike): Promise<void> {
        if (signal.aborted) {
            throw new PlaybackCanceledError(`Segment ${segment.id} was canceled before playback`);
        }

        await this.ensurePlayer();
        const stdin = this.player?.stdin;
        if (!stdin || this.playerFailure) {
            throw this.playerFailure ?? new PlaybackError("The audio player is not available");
        }

        const source = await resolveSource(segment.audio, signal);
        let canceled = false;
        const detachAbort = onAbort(signal, () => {
            canceled = true;
        });

        try {
            for await (const chunk of source) {
                if (canceled || signal.aborted) {
                    throw new PlaybackCanceledError(`Segment ${segment.id} was canceled during playback`);
                }
                if (this.playerFailure) {
                    throw this.playerFailure;
                }
                if (stdin.destroyed) {
                    throw new PlaybackError("The audio player stopped accepting audio");
                }
                if (!stdin.write(chunk)) {
                    await onceWritable(stdin);
                }
            }
        } catch (error) {
            if (error instanceof PlaybackCanceledError || canceled) {
                throw error instanceof PlaybackCanceledError
                    ? error
                    : new PlaybackCanceledError(`Segment ${segment.id} was canceled during playback`);
            }
            // A broken pipe means the shared player died; mark it so the next
            // segment restarts a fresh player instead of reusing a dead one.
            this.handlePlayerError(error instanceof Error ? error : new Error(String(error)));
            throw error instanceof Error ? error : new PlaybackError(String(error), error);
        } finally {
            detachAbort();
        }
    }

    private async ensurePlayer(): Promise<void> {
        if (this.player) {
            return;
        }
        if (this.closed) {
            throw new PlaybackError("The playback channel has been closed.");
        }

        // A previous player died; the next segment gets a fresh process.
        this.playerFailure = undefined;

        let child: PlayerProcess;
        try {
            child = this.spawnFn(this.command, this.args, {
                stdio: ["pipe", "ignore", "pipe"],
            });
        } catch (error) {
            throw new PlaybackError(`Failed to start ${this.command}: ${(error as Error).message}`, error);
        }

        this.player = child;
        this.playerFailure = undefined;

        const stderrChunks: Buffer[] = [];
        child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

        child.on("error", (error: NodeJS.ErrnoException) => {
            const message =
                error.code === "ENOENT"
                    ? `${this.command} not found, necessary to play audio. Install ffmpeg (https://ffmpeg.org/).`
                    : `Failed to start ${this.command}: ${error.message}`;
            this.handlePlayerError(new PlaybackError(message, error));
        });
        child.on("close", (code) => {
            if (this.shuttingDown) {
                // Teardown is driven by close(); nothing to recover here.
                return;
            }
            if (code !== 0 && !this.playerFailure) {
                const detail = Buffer.concat(stderrChunks).toString();
                this.handlePlayerError(
                    new PlaybackError(`${this.command} exited with code ${code}. Stderr: ${detail}`),
                );
            } else if (code === 0 && this.player === child) {
                // The player left on its own; a fresh one is started on demand.
                this.player = undefined;
            }
        });

        // Give the process a tick to fail fast (e.g. ENOENT) before writing.
        await new Promise((resolve) => setImmediate(resolve));
        if (this.playerFailure) {
            throw this.playerFailure;
        }
    }

    private handlePlayerError(error: Error): void {
        if (this.closed) {
            return;
        }
        if (!this.playerFailure) {
            this.playerFailure = error;
        }
        this.player?.stdin.destroy();
        this.player = undefined;
    }
}

async function resolveSource(audio: AudioSource, signal: AbortSignalLike): Promise<AsyncIterable<Uint8Array>> {
    if (typeof audio === "function") {
        const produced = await audio(signal);
        return produced;
    }
    return audio;
}

function onceWritable(stream: NodeJS.WritableStream): Promise<void> {
    return new Promise((resolve, reject) => {
        const onDrain = () => {
            cleanup();
            resolve();
        };
        const onError = (error: Error) => {
            cleanup();
            reject(error);
        };
        const cleanup = () => {
            stream.removeListener("drain", onDrain);
            stream.removeListener("error", onError);
        };
        stream.once("drain", onDrain);
        stream.once("error", onError);
    });
}
