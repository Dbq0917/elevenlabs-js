import { describe, expect, it, jest } from "@jest/globals";
import { type FileHandleLike, FilePlaybackJournal, type FileSystemLike } from "../../../src/wrapper/playback";

class FakeHandle implements FileHandleLike {
    sync = jest.fn(async () => {});
    close = jest.fn(async () => {});
    truncatedTo: number | undefined;

    constructor(private readonly memory: { contents: Buffer }) {}

    async write(data: string): Promise<unknown> {
        this.memory.contents = Buffer.concat([this.memory.contents, Buffer.from(data, "utf8")]);
        return undefined;
    }

    async truncate(len?: number): Promise<unknown> {
        this.truncatedTo = len;
        this.memory.contents = this.memory.contents.subarray(0, len);
        return undefined;
    }
}

function fakeFs(memory: { contents: Buffer }): FileSystemLike {
    return {
        async readFile() {
            return memory.contents;
        },
        async open() {
            return new FakeHandle(memory);
        },
    };
}

describe("FilePlaybackJournal", () => {
    it("starts empty when the file does not exist yet", async () => {
        const memory = { contents: Buffer.alloc(0) };
        const fs: FileSystemLike = {
            async readFile() {
                const error = Object.assign(new Error("missing"), { code: "ENOENT" });
                throw error;
            },
            async open() {
                return new FakeHandle(memory);
            },
        };
        const journal = await FilePlaybackJournal.open("journal.jsonl", fs);
        expect(await journal.has("a")).toBe(false);
    });

    it("appends one flushed record per segment and is idempotent", async () => {
        const memory = { contents: Buffer.alloc(0) };
        const journal = await FilePlaybackJournal.open("journal.jsonl", fakeFs(memory));

        await journal.markPlayed("a");
        await journal.markPlayed("b");
        await journal.markPlayed("a");

        const lines = memory.contents.toString("utf8").trim().split("\n");
        expect(lines).toEqual([JSON.stringify({ id: "a" }), JSON.stringify({ id: "b" })]);
        expect(await journal.has("a")).toBe(true);
        expect(await journal.has("c")).toBe(false);
    });

    it("reloads previously played segments after a restart", async () => {
        const memory = {
            contents: Buffer.from(`${JSON.stringify({ id: "a" })}\n${JSON.stringify({ id: "b" })}\n`, "utf8"),
        };
        const journal = await FilePlaybackJournal.open("journal.jsonl", fakeFs(memory));
        expect(await journal.has("a")).toBe(true);
        expect(await journal.has("b")).toBe(true);
        expect(await journal.has("c")).toBe(false);
    });

    it("discards only a torn trailing record and keeps every earlier one", async () => {
        const good = `${JSON.stringify({ id: "a" })}\n${JSON.stringify({ id: "b" })}\n`;
        const torn = '{"id":"c"';
        const memory = { contents: Buffer.from(good + torn, "utf8") };
        const handle = new FakeHandle(memory);
        const fs: FileSystemLike = {
            async readFile() {
                return memory.contents;
            },
            async open() {
                return handle;
            },
        };

        const journal = await FilePlaybackJournal.open("journal.jsonl", fs);

        expect(await journal.has("a")).toBe(true);
        expect(await journal.has("b")).toBe(true);
        expect(await journal.has("c")).toBe(false);
        expect(handle.truncatedTo).toBe(Buffer.byteLength(good, "utf8"));
        expect(memory.contents.toString("utf8")).toBe(good);
    });

    it("tolerates a trailing blank fragment from a killed write", async () => {
        const good = `${JSON.stringify({ id: "a" })}\n`;
        const memory = { contents: Buffer.from(`${good}\n  \n`, "utf8") };
        const handle = new FakeHandle(memory);
        const fs: FileSystemLike = {
            async readFile() {
                return memory.contents;
            },
            async open() {
                return handle;
            },
        };

        const journal = await FilePlaybackJournal.open("journal.jsonl", fs);
        expect(await journal.has("a")).toBe(true);
        expect(handle.truncatedTo).toBe(Buffer.byteLength(good, "utf8"));
    });
});
