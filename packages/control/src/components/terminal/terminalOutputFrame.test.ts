import { expect, test } from "bun:test";
import { decodeTerminalOutputFrame } from "./terminalOutputFrame";

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).buffer;

test("output envelopes preserve ANSI, Unicode and the PTY grid", () => {
  const frame = { type: "output", cols: 80, rows: 24, data: "\x1b[H│ 🔨 moderation │\r\n" };
  expect(decodeTerminalOutputFrame(encode(frame))).toEqual({
    cols: 80,
    rows: 24,
    data: frame.data,
  });
});

test("malformed output cannot resize the terminal", () => {
  for (const patch of [
    { cols: 0 },
    { rows: -1 },
    { rows: 1.5 },
    { data: null },
    { type: "resize" },
  ]) {
    expect(() =>
      decodeTerminalOutputFrame(encode({ type: "output", cols: 80, rows: 24, data: "", ...patch })),
    ).toThrow();
  }
});
