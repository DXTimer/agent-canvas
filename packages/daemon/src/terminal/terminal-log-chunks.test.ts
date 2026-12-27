import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { flushTerminalLogs, writeTerminalLogChunk } from "./backends";

// The terminal log is written once per PTY chunk, on the path that forwards
// output to the client. It must not block that path, and it must not reorder a
// session's output while not blocking it.

const temporary: string[] = [];
function logPath(name = "terminal.log") {
  const dir = mkdtempSync(join(tmpdir(), "agent-canvas-termlog-"));
  temporary.push(dir);
  return join(dir, name);
}

afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("chunks land in the order they were written", async () => {
  const path = logPath();
  for (let index = 0; index < 200; index += 1) writeTerminalLogChunk(path, "pty", `${index}\n`);
  await flushTerminalLogs();

  const written = readFileSync(path, "utf8").trim().split("\n");
  expect(written).toHaveLength(200);
  expect(written[0]).toBe("0");
  expect(written[199]).toBe("199");
  // Order is the property the chaining exists for, so assert all of it.
  expect(written).toEqual(Array.from({ length: 200 }, (_, index) => String(index)));
});

test("writing does not block the caller", () => {
  // The point of the change: the forward path returns before the disk does.
  const path = logPath();
  const started = performance.now();
  for (let index = 0; index < 500; index += 1) writeTerminalLogChunk(path, "pty", "x".repeat(512));
  const elapsed = performance.now() - started;

  // 500 synchronous appends of 512 bytes take far longer than this.
  expect(elapsed).toBeLessThan(50);
});

test("two files do not wait for each other", async () => {
  const first = logPath("a.log");
  const second = logPath("b.log");
  writeTerminalLogChunk(first, "pty", "a\n");
  writeTerminalLogChunk(second, "pty", "b\n");
  await flushTerminalLogs();

  expect(readFileSync(first, "utf8")).toBe("a\n");
  expect(readFileSync(second, "utf8")).toBe("b\n");
});

test("a failing write is reported, not swallowed, and does not wedge the chain", async () => {
  // A silently failing log looks exactly like an idle session.
  const path = join(logPath(), "missing-directory", "terminal.log");
  const errors: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  try {
    writeTerminalLogChunk(path, "pty", "doomed\n");
    await flushTerminalLogs();
  } finally {
    console.error = original;
  }
  expect(errors.length).toBeGreaterThan(0);

  // The next write to a good path still works.
  const good = logPath("after.log");
  writeTerminalLogChunk(good, "pty", "fine\n");
  await flushTerminalLogs();
  expect(readFileSync(good, "utf8")).toBe("fine\n");
});
