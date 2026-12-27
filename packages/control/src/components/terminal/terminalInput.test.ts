import { describe, expect, test } from "bun:test";
import { encodeBracketedTerminalPaste, hasTerminalLineBreak } from "./terminalInput";

describe("terminal paste input", () => {
  test("detects all clipboard line ending styles", () => {
    expect(hasTerminalLineBreak("one line")).toBe(false);
    expect(hasTerminalLineBreak("first\nsecond")).toBe(true);
    expect(hasTerminalLineBreak("first\rsecond")).toBe(true);
  });

  test("normalizes and brackets multiline clipboard text", () => {
    expect(encodeBracketedTerminalPaste("first\r\n\r\nsecond\nthird")).toBe(
      "\x1b[200~first\r\rsecond\rthird\x1b[201~",
    );
  });
});
