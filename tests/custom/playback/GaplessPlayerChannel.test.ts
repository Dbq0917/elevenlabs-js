import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, jest } from "@jest/globals";
import type { PlaybackSegmentInput, PlayerProcess } from "../../../src/wrapper/playback";
import { GaplessPlayerChannel, PlaybackCanceledError } from "../../../src/wrapper/playback";

class FakeChild extends EventEmitter {
    readonly stdin = new PassThrough();
    readonly stderr = new PassThrough();
    readonly chunks: Buffer[] = [];

    constructor() {
        super();
        this.stdin.on("data", (chunk: Buffer) => this.chunks.push(chunk));
        this.stdin.on("error", () => {});
    }

    readonly kill = jest.fn(() => {
        setImmediate(() => this.emit("close", 0));
        return true;
    });
}

function spawnStub(children: FakeChild[]) {
    return jest.fn(() => {
        const child = new FakeChild();
        children.push(child);
        return child as unknown as PlayerProcess;
    });
}

async function* audio(id: string): AsyncGenerator<Uint8Array> {
    yield new TextEncoder().encode(`${id}-1`);
    yield new TextEncoder().encode(`${id}-2`);
}

function segment(id: string): PlaybackSegmentInput {
    return { id, audio: () => audio(id) };
}

function neverAborted(): AbortSignal {
    return new AbortController().signal;
}

describe("GaplessPlayerChannel", () => {
    it("pipes multiple segments in order into one long-lived player", async () => {
        const children: FakeChild[] = [];
        const spawnFn = spawnStub(children);
        const channel = new GaplessPlayerChannel({ spawnFn, closeTimeoutMs: 10 });

        await Promise.all([
            channel.write(segment("a"), neverAborted()),
            channel.write(segment("b"), neverAborted()),
            channel.write(segment("c"), neverAborted()),
        ]);

        expect(spawnFn).toHaveBeenCalledTimes(1);
        expect(children[0].chunks.map((chunk) => chunk.toString("utf8"))).toEqual([
            "a-1",
            "a-2",
            "b-1",
            "b-2",
            "c-1",
            "c-2",
        ]);
        await channel.close();
        expect(children[0].kill).toHaveBeenCalledTimes(1);
    });

    it("ends stdin before killing the player on close so the tail audio is not dropped", async () => {
        const children: FakeChild[] = [];
        const channel = new GaplessPlayerChannel({ spawnFn: spawnStub(children), closeTimeoutMs: 10 });
        await channel.write(segment("a"), neverAborted());

        const ended = new Promise<void>((resolve) => children[0].stdin.on("end", resolve));
        const closePromise = channel.close();
        await expect(ended).resolves.toBeUndefined();
        await closePromise;
        expect(children[0].kill).toHaveBeenCalledTimes(1);
    });

    it("restarts a fresh player after the shared player dies and keeps serving later segments", async () => {
        const children: FakeChild[] = [];
        const spawnFn = spawnStub(children);
        const channel = new GaplessPlayerChannel({ spawnFn, closeTimeoutMs: 10 });

        const firstWrite = channel.write(segment("a"), neverAborted());
        // The player crashes while segment a is still in flight.
        setImmediate(() => {
            children[0].stdin.destroy(new Error("EPIPE"));
            children[0].emit("close", 1);
        });
        await expect(firstWrite).rejects.toThrow();

        const secondWrite = await channel.write(segment("b"), neverAborted());
        expect(secondWrite).toBeUndefined();
        expect(spawnFn).toHaveBeenCalledTimes(2);
        expect(children[1].chunks.map((chunk) => chunk.toString("utf8"))).toEqual(["b-1", "b-2"]);
        await channel.close();
    });

    it("reports a missing binary through an ENOENT error event", async () => {
        const channel = new GaplessPlayerChannel({
            spawnFn: jest.fn(() => {
                const child = new FakeChild();
                setImmediate(() => child.emit("error", Object.assign(new Error("missing"), { code: "ENOENT" })));
                return child as unknown as PlayerProcess;
            }),
        });

        await expect(channel.write(segment("a"), neverAborted())).rejects.toThrow("ffplay not found");
    });

    it("cancels a segment without killing the shared player", async () => {
        const children: FakeChild[] = [];
        const channel = new GaplessPlayerChannel({ spawnFn: spawnStub(children), closeTimeoutMs: 10 });
        const controller = new AbortController();

        const promise = channel.write(
            {
                id: "a",
                audio: async function* () {
                    yield new Uint8Array([1]);
                    controller.abort();
                    yield new Uint8Array([2]);
                },
            },
            controller.signal,
        );

        await expect(promise).rejects.toBeInstanceOf(PlaybackCanceledError);
        expect(children[0].kill).not.toHaveBeenCalled();

        // The same player keeps serving the next segment.
        await channel.write(segment("b"), neverAborted());
        expect(children).toHaveLength(1);
        expect(children[0].chunks.map((chunk) => chunk.toString("utf8"))).toContain("b-1");
        await channel.close();
    });
});
