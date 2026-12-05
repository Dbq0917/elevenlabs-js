import { describe, expect, it, jest } from "@jest/globals";
import {
    type AbortSignalLike,
    PlaybackCanceledError,
    PlaybackQueue,
    type PlaybackSegmentInput,
    type PlayerChannel,
} from "../../../src/wrapper/playback";

interface LoggedWrite {
    id: string;
    startedAt: number;
    finishedAt: number;
}

class FakeChannel implements PlayerChannel {
    readonly writes: LoggedWrite[] = [];
    private active: string | undefined;
    close = jest.fn(async () => {});

    constructor(private readonly failIds = new Set<string>()) {}

    async write(segment: PlaybackSegmentInput): Promise<void> {
        if (this.active !== undefined) {
            throw new Error(`overlapping playback: ${this.active} and ${segment.id}`);
        }
        this.active = segment.id;
        const startedAt = Date.now();
        // Drain the source so prefetch/backpressure paths are exercised.
        for await (const _chunk of this.iterate(segment)) {
            // no-op
        }
        await delay(5);
        const finishedAt = Date.now();
        this.writes.push({ id: segment.id, startedAt, finishedAt });
        this.active = undefined;
        if (this.failIds.has(segment.id)) {
            throw new Error(`player failed for ${segment.id}`);
        }
    }

    private async *iterate(segment: PlaybackSegmentInput): AsyncGenerator<Uint8Array> {
        const source = typeof segment.audio === "function" ? await segment.audio(fakeSignal()) : segment.audio;
        yield* source;
    }
}

function fakeSignal(): AbortSignalLike {
    return {
        aborted: false,
        addEventListener() {},
        removeEventListener() {},
    };
}

class MemoryJournal {
    readonly marked: string[] = [];
    private readonly played = new Set<string>();

    async has(id: string): Promise<boolean> {
        return this.played.has(id);
    }

    async markPlayed(id: string): Promise<void> {
        if (!this.played.has(id)) {
            this.played.add(id);
            this.marked.push(id);
        }
    }
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function* bytes(id: string, chunks = 3): AsyncGenerator<Uint8Array> {
    for (let index = 0; index < chunks; index++) {
        yield new TextEncoder().encode(`${id}:${index}`);
    }
}

function segment(id: string): PlaybackSegmentInput {
    return { id, audio: () => bytes(id) };
}

describe("PlaybackQueue", () => {
    it("plays every segment once, in order, on a single audio path", async () => {
        const channel = new FakeChannel();
        const queue = new PlaybackQueue({ channel: () => channel });

        const results = await Promise.all([
            queue.enqueue(segment("a")),
            queue.enqueue(segment("b")),
            queue.enqueue(segment("c")),
        ]);

        expect(results.map((result) => result.outcome)).toEqual(["played", "played", "played"]);
        expect(channel.writes.map((write) => write.id)).toEqual(["a", "b", "c"]);
        for (let index = 1; index < channel.writes.length; index++) {
            expect(channel.writes[index].startedAt).toBeGreaterThanOrEqual(channel.writes[index - 1].finishedAt);
        }
        await queue.close();
    });

    it("de-duplicates concurrent requests for the same segment onto one play", async () => {
        const channel = new FakeChannel();
        const queue = new PlaybackQueue({ channel: () => channel });
        const shared = segment("dup");

        const [first, second, third] = await Promise.all([
            queue.enqueue(shared),
            queue.enqueue({ ...shared }),
            queue.enqueue({ ...shared }),
        ]);

        expect(channel.writes.map((write) => write.id)).toEqual(["dup"]);
        expect(first).toBe(second);
        expect(second).toBe(third);
        await queue.close();
    });

    it("isolates a failed segment and keeps playing the rest without reordering", async () => {
        const channel = new FakeChannel(new Set(["boom"]));
        const queue = new PlaybackQueue({ channel: () => channel });

        const results = await Promise.all([
            queue.enqueue(segment("a")),
            queue.enqueue(segment("boom")),
            queue.enqueue(segment("b")),
        ]);

        expect(results.map((result) => result.outcome)).toEqual(["played", "failed", "played"]);
        expect(results[1].error).toBeInstanceOf(Error);
        expect(channel.writes.map((write) => write.id)).toEqual(["a", "boom", "b"]);
        await queue.close();
    });

    it("skips segments already recorded in the journal (restart resume)", async () => {
        const journal = new MemoryJournal();
        await journal.markPlayed("old");
        journal.marked.length = 0;
        const channel = new FakeChannel();
        const queue = new PlaybackQueue({ channel: () => channel, journal });

        const results = await Promise.all([queue.enqueue(segment("old")), queue.enqueue(segment("new"))]);

        expect(results.map((result) => result.outcome)).toEqual(["already-played", "played"]);
        expect(channel.writes.map((write) => write.id)).toEqual(["new"]);
        expect(journal.marked).toEqual(["new"]);
        await queue.close();
    });

    it("still plays a buffered segment after earlier queued segments are skipped by the journal", async () => {
        const journal = new MemoryJournal();
        await journal.markPlayed("a");
        await journal.markPlayed("b");
        const channel = new FakeChannel();
        const queue = new PlaybackQueue({ channel: () => channel, journal });

        const results = await Promise.all([
            queue.enqueue(segment("a")),
            queue.enqueue(segment("b")),
            queue.enqueue(segment("c")),
        ]);

        expect(results.map((result) => result.outcome)).toEqual(["already-played", "already-played", "played"]);
        expect(channel.writes.map((write) => write.id)).toEqual(["c"]);
        await queue.close();
    });

    it("does not open the player when every segment is already played", async () => {
        const journal = new MemoryJournal();
        await journal.markPlayed("a");
        await journal.markPlayed("b");
        let created = 0;
        const channel = new FakeChannel();
        const queue = new PlaybackQueue({
            journal,
            channel: () => {
                created += 1;
                return channel;
            },
        });

        const results = await Promise.all([queue.enqueue(segment("a")), queue.enqueue(segment("b"))]);
        expect(results.map((result) => result.outcome)).toEqual(["already-played", "already-played"]);
        expect(created).toBe(0);
        expect(channel.writes).toHaveLength(0);
        await queue.close();
    });

    it("never marks a failed segment as played in the journal", async () => {
        const journal = new MemoryJournal();
        const channel = new FakeChannel(new Set(["boom"]));
        const queue = new PlaybackQueue({ channel: () => channel, journal });

        const [result] = await Promise.all([queue.enqueue(segment("boom"))]);
        expect(result.outcome).toBe("failed");
        expect(journal.marked).toEqual([]);
        expect(await journal.has("boom")).toBe(false);
        await queue.close();
    });

    it("cancels a queued segment before it reaches the player", async () => {
        const channel = new FakeChannel();
        const queue = new PlaybackQueue({ channel: () => channel });
        const controller = new AbortController();

        const first = queue.enqueue(segment("a"));
        const canceled = queue.enqueue(segment("b"), { signal: controller.signal });
        controller.abort();
        const results = await Promise.all([first, canceled]);

        expect(results.map((result) => result.outcome)).toEqual(["played", "canceled"]);
        expect(channel.writes.map((write) => write.id)).toEqual(["a"]);
        await queue.close();
    });

    it("re-enqueuing a segment after it finished starts a fresh play", async () => {
        const channel = new FakeChannel();
        const queue = new PlaybackQueue({ channel: () => channel });

        await queue.enqueue(segment("again"));
        const second = await queue.enqueue(segment("again"));

        expect(second.outcome).toBe("played");
        expect(channel.writes.filter((write) => write.id === "again")).toHaveLength(2);
        await queue.close();
    });

    it("cancels everything still queued on close and closes the audio path", async () => {
        const gate = new Promise<void>(() => {});
        const channel: PlayerChannel = {
            close: jest.fn(async () => {}),
            write: jest.fn(async (seg: PlaybackSegmentInput, signal: AbortSignalLike) => {
                if (seg.id === "first") {
                    await new Promise<void>((resolve, reject) => {
                        signal.addEventListener("abort", () => reject(new PlaybackCanceledError("closing")));
                        gate.then(resolve);
                    });
                }
            }),
        };
        const queue = new PlaybackQueue({ channel: () => channel });
        queue.enqueue(segment("first"));
        const pending = queue.enqueue(segment("later"));
        await delay(5);
        await queue.close();
        expect((await pending).outcome).toBe("canceled");
        expect(channel.close).toHaveBeenCalledTimes(1);
    });

    it("reports an already-aborted enqueue as canceled without playing", async () => {
        const channel = new FakeChannel();
        const queue = new PlaybackQueue({ channel: () => channel });
        const controller = new AbortController();
        controller.abort();

        const result = await queue.enqueue(segment("x"), { signal: controller.signal });
        expect(result.outcome).toBe("canceled");
        expect(channel.writes).toHaveLength(0);
        await queue.close();
    });

    it("propagates an in-flight abort as a canceled outcome", async () => {
        const channel: PlayerChannel = {
            close: jest.fn(async () => {}),
            write: jest.fn((_segment: PlaybackSegmentInput, signal: AbortSignalLike) => {
                return new Promise((_resolve, reject) => {
                    signal.addEventListener("abort", () => reject(new PlaybackCanceledError("aborted")));
                });
            }),
        };
        const queue = new PlaybackQueue({ channel: () => channel });
        const controller = new AbortController();

        const promise = queue.enqueue(segment("long"), { signal: controller.signal });
        await delay(10);
        controller.abort();
        expect((await promise).outcome).toBe("canceled");
        await queue.close();
    });
});
