import { describe, expect, test } from "bun:test";
import { isTerminalDeviceReport } from "./device-reports";

describe("isTerminalDeviceReport", () => {
  // Captured from the shipped @xterm/xterm build by writing each query into a
  // terminal and recording what it emitted with no user input at all.
  const XTERM_ANSWERS = {
    "DA1 (ESC[c)": "\x1b[?1;2c",
    "DA2 (ESC[>c)": "\x1b[>0;276;0c",
    "cursor position (ESC[6n)": "\x1b[1;1R",
    "device status (ESC[5n)": "\x1b[0n",
    "mode report (ESC[?2004$p)": "\x1b[?2004;2$y",
  };

  for (const [name, reply] of Object.entries(XTERM_ANSWERS)) {
    test(`drops the ${name} reply a viewer sends unprompted`, () => {
      expect(isTerminalDeviceReport(reply)).toBe(true);
      expect(isTerminalDeviceReport(Buffer.from(reply, "utf8"))).toBe(true);
    });
  }

  test("lets ordinary typing through", () => {
    for (const input of ["y", "1", "\r", "\x1b", "\x03", "hello", "\t", " "]) {
      expect(isTerminalDeviceReport(input)).toBe(false);
    }
  });

  test("lets real key escape sequences through", () => {
    // Arrow keys and friends are host-to-terminal input, not reports, and a
    // selection prompt is driven entirely by these.
    for (const key of ["\x1b[A", "\x1b[B", "\x1b[C", "\x1b[D", "\x1b[Z", "\x1b[3~", "\x1b[13;2u"]) {
      expect(isTerminalDeviceReport(key)).toBe(false);
    }
  });

  test("does not swallow a paste that merely contains a report-shaped substring", () => {
    // Whole-frame match only: the danger of a loose filter is eating real input.
    expect(isTerminalDeviceReport("see \x1b[?1;2c in the docs")).toBe(false);
    expect(isTerminalDeviceReport("\x1b[200~\x1b[?1;2c\x1b[201~")).toBe(false);
    expect(isTerminalDeviceReport("\x1b[?1;2c\r")).toBe(false);
  });

  test("ignores anything that is not a CSI sequence", () => {
    expect(isTerminalDeviceReport("")).toBe(false);
    expect(isTerminalDeviceReport("\x1b]11;rgb:0000/0000/0000\x07")).toBe(false);
    expect(isTerminalDeviceReport("\x1bP>|xterm\x1b\\")).toBe(false);
  });
});
