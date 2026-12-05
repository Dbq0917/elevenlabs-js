import { promises as fsp } from "node:fs";
import type { PlaybackJournal } from "./types";

interface JournalRecord {
    id: string;
}

export interface FileSystemLike {
    readFile(path: string): Promise<Buffer>;
    open(path: string, flags: string): Promise<FileHandleLike>;
}

export interface FileHandleLike {
    write(data: string): Promise<unknown>;
    truncate(len?: number): Promise<unknown>;
    sync(): Promise<unknown>;
    close(): Promise<unknown>;
}

const ENOENT = "ENOENT";

/**
 * Append-only, line-delimited (JSONL) playback record.
 *
 * Every {@link markPlayed} appends one self-contained record and flushes it to
 * disk before resolving. If the process is killed while writing, only the
 * final line can be torn: on the next open the trailing, unparseable line is
 * discarded and the file is truncated back to the last good record, so the
 * rest of the history stays usable.
 */
export class FilePlaybackJournal implements PlaybackJournal {
    private readonly played = new Set<string>();
    private handle: FileHandleLike;
    private writeChain: Promise<void> = Promise.resolve();

    private constructor(
        readonly _filePath: string,
        handle: FileHandleLike,
    ) {
        this.handle = handle;
    }

    static async open(filePath: string, fs: FileSystemLike = fsp): Promise<FilePlaybackJournal> {
        let contents: Buffer;
        try {
            contents = await fs.readFile(filePath);
        } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code !== ENOENT) {
                throw error;
            }
            contents = Buffer.alloc(0);
        }

        const handle = await fs.open(filePath, "a");
        const journal = new FilePlaybackJournal(filePath, handle);
        const validLength = journal.recover(contents);
        if (validLength < contents.length) {
            await handle.truncate(validLength);
            await handle.sync();
        }
        return journal;
    }

    /**
     * Loads every well-formed record and returns the byte length of the good
     * prefix. A torn write can only affect the final record, so parsing stops
     * at the first bad line and the caller truncates the bytes beyond it.
     */
    private recover(contents: Buffer): number {
        let offset = 0;
        let validLength = 0;

        while (offset < contents.length) {
            const newline = contents.indexOf("\n", offset);
            const lineEnd = newline === -1 ? contents.length : newline + 1;
            const rawLine = contents.subarray(offset, newline === -1 ? contents.length : newline).toString("utf8");
            const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

            if (line.trim() === "") {
                // A final blank fragment is also a torn write, not a record.
                break;
            }
            const record = parseRecord(line);
            if (record === undefined) {
                break;
            }
            this.played.add(record.id);
            validLength = lineEnd;
            offset = lineEnd;
        }

        return validLength;
    }

    async has(segmentId: string): Promise<boolean> {
        return this.played.has(segmentId);
    }

    markPlayed(segmentId: string): Promise<void> {
        if (this.played.has(segmentId)) {
            return Promise.resolve();
        }
        this.played.add(segmentId);

        this.writeChain = this.writeChain.then(async () => {
            await this.handle.write(`${JSON.stringify({ id: segmentId } satisfies JournalRecord)}\n`);
            await this.handle.sync();
        });
        return this.writeChain;
    }

    async close(): Promise<void> {
        await this.writeChain;
        await this.handle.close();
    }
}

function parseRecord(line: string): JournalRecord | undefined {
    try {
        const value: unknown = JSON.parse(line);
        if (typeof value === "object" && value !== null && typeof (value as JournalRecord).id === "string") {
            return value as JournalRecord;
        }
    } catch {
        // Fall through to undefined.
    }
    return undefined;
}
