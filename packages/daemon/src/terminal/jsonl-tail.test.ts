import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { consumeAppendedJsonl, readLastCompleteJsonlLine } from "./jsonl-tail";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "jsonl-tail-"));
  return join(dir, "events.jsonl");
}

describe("consumeAppendedJsonl", () => {
  test("reads appended complete records exactly once using byte offsets", () => {
    const path = fixture();
    writeFileSync(path, '{"text":"héllo"}\n');
    const lines: string[] = [];

    const first = consumeAppendedJsonl(path, 0, (line) => lines.push(line));
    expect(lines).toEqual(['{"text":"héllo"}']);
    expect(first.nextOffset).toBe(Buffer.byteLength('{"text":"héllo"}\n'));

    const unchanged = consumeAppendedJsonl(path, first.nextOffset, (line) => lines.push(line));
    expect(unchanged.bytesRead).toBe(0);
    expect(lines).toHaveLength(1);

    appendFileSync(path, '{"text":"next"}\n');
    const appended = consumeAppendedJsonl(path, unchanged.nextOffset, (line) => lines.push(line));
    expect(appended.linesRead).toBe(1);
    expect(lines).toEqual(['{"text":"héllo"}', '{"text":"next"}']);
  });

  test("leaves a partial record uncommitted until its newline arrives", () => {
    const path = fixture();
    writeFileSync(path, '{"partial":true');
    const lines: string[] = [];

    const partial = consumeAppendedJsonl(path, 0, (line) => lines.push(line));
    expect(partial.nextOffset).toBe(0);
    expect(lines).toEqual([]);

    appendFileSync(path, "}\n");
    const completed = consumeAppendedJsonl(path, partial.nextOffset, (line) => lines.push(line));
    expect(completed.nextOffset).toBe(Buffer.byteLength('{"partial":true}\n'));
    expect(lines).toEqual(['{"partial":true}']);
  });

  test("resets safely when a file is truncated", () => {
    const path = fixture();
    writeFileSync(path, '{"old":true}\n');
    const old = consumeAppendedJsonl(path, 0, () => {});

    truncateSync(path, 0);
    appendFileSync(path, '{"new":true}\n');
    const lines: string[] = [];
    const reset = consumeAppendedJsonl(path, old.cursor, (line) => lines.push(line));

    expect(reset.reset).toBe(true);
    expect(lines).toEqual(['{"new":true}']);
  });

  test("keeps an EOF cursor when only the filesystem device id changes", () => {
    const path = fixture();
    writeFileSync(path, '{"persisted":true}\n');
    const initial = consumeAppendedJsonl(path, 0, () => {});
    const afterReboot = {
      ...initial.cursor,
      device: initial.cursor.device + 1,
    };
    const lines: string[] = [];

    const resumed = consumeAppendedJsonl(path, afterReboot, (line) => lines.push(line));

    expect(resumed.reset).toBe(false);
    expect(resumed.bytesRead).toBe(0);
    expect(lines).toEqual([]);
  });

  test("streams records larger than the internal read buffer", () => {
    const path = fixture();
    const value = "x".repeat(200_000);
    writeFileSync(path, `${JSON.stringify({ value })}\n`);
    const lines: string[] = [];

    const result = consumeAppendedJsonl(path, 0, (line) => lines.push(line));

    expect(result.linesRead).toBe(1);
    expect(JSON.parse(lines[0]!) as { value: string }).toEqual({ value });
  });

  test("reads the final complete record without scanning from the beginning", () => {
    const path = fixture();
    const value = "x".repeat(200_000);
    writeFileSync(path, `{"first":true}\n${JSON.stringify({ value })}\n`);

    expect(JSON.parse(readLastCompleteJsonlLine(path)!) as { value: string }).toEqual({ value });
  });
});
