import { expect, test } from "bun:test";
import { MAX_TERMINAL_CLIPBOARD_LENGTH, TerminalClipboardParser } from "./terminalClipboard";

const osc = (text: string, end = "\x07") =>
  `\x1b]52;c;${Buffer.from(text).toString("base64")}${end}`;

test("OSC 52 survives every byte boundary and decodes Unicode", () => {
  const packet = osc("copied café 🦊\nsecond line", "\x1b\\");
  const copies: string[] = [];
  const parser = new TerminalClipboardParser();
  for (const byte of Buffer.from(`ordinary output${packet}after`))
    parser.write(Uint8Array.of(byte), (text) => copies.push(text));
  expect(copies).toEqual(["copied café 🦊\nsecond line"]);
});

test("Claude's raw OSC 52 plus tmux passthrough writes only once", () => {
  const packet = osc("Claude selection");
  const copies: string[] = [];
  new TerminalClipboardParser().write(
    `${packet}\x1bPtmux;${packet.replaceAll("\x1b", "\x1b\x1b")}\x1b\\`,
    (text) => copies.push(text),
  );
  expect(copies).toEqual(["Claude selection"]);
});

test("clipboard queries, unrelated OSC, malformed data and embedded control strings do not copy", () => {
  const copies: string[] = [];
  const parser = new TerminalClipboardParser();
  for (const packet of [
    "\x1b]52;c;?\x07",
    "\x1b]0;c;SGVsbG8=\x07",
    "\x1b]52;c;not base64\x07",
    "\x1b]52;c;====\x07",
    "\x1b]52;c;/w==\x07",
    `\x1b_hidden${osc("hidden")}\x1b\\`,
    "\x1b]52;c;SGVsbG8=\x18\x07",
  ])
    parser.write(packet, (text) => copies.push(text));
  expect(copies).toEqual([]);
  parser.write(osc("next valid copy"), (text) => copies.push(text));
  expect(copies).toEqual(["next valid copy"]);
});

test("oversized OSC is discarded and reset drops a partial request", () => {
  const copies: string[] = [];
  const parser = new TerminalClipboardParser();
  parser.write(`\x1b]52;c;${"A".repeat(MAX_TERMINAL_CLIPBOARD_LENGTH + 1)}\x07`, (text) =>
    copies.push(text),
  );
  parser.write("\x1b]52;c;SGVs", (text) => copies.push(text));
  parser.reset();
  parser.write(`bG8=\x07${osc("recovered")}`, (text) => copies.push(text));
  expect(copies).toEqual(["recovered"]);
});
