import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import { FilePlaybackJournal } from "../../../src/wrapper/playback";

describe("FilePlaybackJournal on the real file system", () => {
    let dir: string;
    let file: string;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "journal-"));
        file = path.join(dir, "journal.jsonl");
    });

    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("persists played segments and skips them after a simulated restart", async () => {
        const first = await FilePlaybackJournal.open(file);
        await first.markPlayed("seg-1");
        await first.markPlayed("seg-2");
        await first.close();

        const restarted = await FilePlaybackJournal.open(file);
        expect(await restarted.has("seg-1")).toBe(true);
        expect(await restarted.has("seg-2")).toBe(true);
        expect(await restarted.has("seg-3")).toBe(false);

        await restarted.markPlayed("seg-3");
        await restarted.close();

        const lines = fs.readFileSync(file, "utf8").trim().split("\n");
        expect(lines).toEqual([
            JSON.stringify({ id: "seg-1" }),
            JSON.stringify({ id: "seg-2" }),
            JSON.stringify({ id: "seg-3" }),
        ]);
    });

    it("recovers when the process was killed mid-write, losing only the last record", async () => {
        fs.writeFileSync(
            file,
            `${JSON.stringify({ id: "seg-1" })}\n${JSON.stringify({ id: "seg-2" })}\n{"id":"seg-3"`,
            "utf8",
        );

        const journal = await FilePlaybackJournal.open(file);
        expect(await journal.has("seg-1")).toBe(true);
        expect(await journal.has("seg-2")).toBe(true);
        expect(await journal.has("seg-3")).toBe(false);
        await journal.close();

        // The torn tail was truncated back to the last complete record.
        expect(fs.readFileSync(file, "utf8")).toBe(
            `${JSON.stringify({ id: "seg-1" })}\n${JSON.stringify({ id: "seg-2" })}\n`,
        );
    });
});
