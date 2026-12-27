import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

const READ_BUFFER_BYTES = 64 * 1024;
const CHECKPOINT_BYTES = 4 * 1024;

export type JsonlTailCursor = {
  offset: number;
  device: number;
  inode: number;
  checkpoint: string;
  /** One causal link for incremental Claude ingestion across daemon restarts. */
  claudeTurnOrigin?: { uuid: string; kind: "user" | "system" };
  /** Old readers skipped native task metadata; repair it once, not on every restart. */
  claudeTaskFactsVersion?: 1 | 2;
};

export type JsonlTailResult = {
  cursor: JsonlTailCursor;
  nextOffset: number;
  fileSize: number;
  reset: boolean;
  linesRead: number;
  bytesRead: number;
};

export function jsonlTailCursorsEqual(left: JsonlTailCursor, right: JsonlTailCursor) {
  return (
    left.offset === right.offset &&
    left.device === right.device &&
    left.inode === right.inode &&
    left.checkpoint === right.checkpoint
  );
}

/**
 * Consume only complete JSONL records appended after `offset`.
 *
 * Offsets are byte offsets, not JavaScript string lengths. A trailing partial
 * record is deliberately left uncommitted and reread on the next call, which
 * also prevents splitting a multi-byte UTF-8 character across reads.
 */
export function consumeAppendedJsonl(
  path: string,
  cursor: JsonlTailCursor | number,
  consumeLine: (line: string, source: { offset: number; inode: number }) => unknown,
  budget: { maxLines?: number; maxBytes?: number } = {},
): JsonlTailResult {
  const file = openSync(path, "r");
  try {
    const stat = fstatSync(file);
    const fileSize = stat.size;
    const previous =
      typeof cursor === "number"
        ? { offset: cursor, device: stat.dev, inode: stat.ino, checkpoint: "" }
        : cursor;
    // APFS can report a different device id for the same file after a reboot.
    // The stable path, inode, size, and checkpoint still prove continuity; a
    // device-only change must not replay an entire historical transcript.
    const identityChanged = previous.inode !== stat.ino;
    const checkpointChanged =
      previous.offset > 0 &&
      previous.offset <= fileSize &&
      previous.checkpoint !== "" &&
      previous.checkpoint !== checkpointAt(file, previous.offset);
    const reset = fileSize < previous.offset || identityChanged || checkpointChanged;
    let position = reset ? 0 : previous.offset;
    const initialOffset = position;
    let nextOffset = position;
    let linesRead = 0;
    let bytesRead = 0;
    const buffer = Buffer.allocUnsafe(READ_BUFFER_BYTES);
    let pending: Buffer[] = [];
    let pendingBytes = 0;

    scan: while (position < fileSize) {
      const requested = Math.min(buffer.length, fileSize - position);
      const count = readSync(file, buffer, 0, requested, position);
      if (count < 1) break;
      bytesRead += count;

      let segmentStart = 0;
      for (let index = 0; index < count; index += 1) {
        if (buffer[index] !== 0x0a) continue;
        const segment = buffer.subarray(segmentStart, index);
        const lineBuffer =
          pendingBytes === 0
            ? segment
            : Buffer.concat([...pending, segment], pendingBytes + segment.length);
        if (
          consumeLine(lineBuffer.toString("utf8").replace(/\r$/, ""), {
            offset: nextOffset,
            inode: stat.ino,
          }) === false
        )
          break scan;
        linesRead += 1;
        nextOffset = position + index + 1;
        pending = [];
        pendingBytes = 0;
        segmentStart = index + 1;
        if (
          linesRead >= (budget.maxLines ?? Infinity) ||
          nextOffset - initialOffset >= (budget.maxBytes ?? Infinity)
        )
          break scan;
      }

      if (segmentStart < count) {
        const tail = Buffer.from(buffer.subarray(segmentStart, count));
        pending.push(tail);
        pendingBytes += tail.length;
      }
      position += count;
    }

    return {
      cursor: {
        offset: nextOffset,
        device: stat.dev,
        inode: stat.ino,
        checkpoint: checkpointAt(file, nextOffset),
      },
      nextOffset,
      fileSize,
      reset,
      linesRead,
      bytesRead,
    };
  } finally {
    closeSync(file);
  }
}

export function readLastCompleteJsonlLine(path: string) {
  const file = openSync(path, "r");
  try {
    let end = fstatSync(file).size;
    const byte = Buffer.allocUnsafe(1);
    while (end > 0) {
      readSync(file, byte, 0, 1, end - 1);
      if (byte[0] !== 0x0a && byte[0] !== 0x0d) break;
      end -= 1;
    }
    if (end < 1) return undefined;

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    while (end > 0) {
      const start = Math.max(0, end - READ_BUFFER_BYTES);
      const chunk = Buffer.allocUnsafe(end - start);
      const count = readSync(file, chunk, 0, chunk.length, start);
      const newline = chunk.subarray(0, count).lastIndexOf(0x0a);
      const segment = Buffer.from(chunk.subarray(newline + 1, count));
      chunks.unshift(segment);
      totalBytes += segment.length;
      if (newline !== -1) break;
      end = start;
    }
    return Buffer.concat(chunks, totalBytes).toString("utf8").replace(/\r$/, "");
  } finally {
    closeSync(file);
  }
}

function checkpointAt(file: number, offset: number) {
  if (offset < 1) return "";
  const start = Math.max(0, offset - CHECKPOINT_BYTES);
  const buffer = Buffer.allocUnsafe(offset - start);
  const count = readSync(file, buffer, 0, buffer.length, start);
  return createHash("sha256").update(buffer.subarray(0, count)).digest("base64");
}
