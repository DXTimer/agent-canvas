import { describe, expect, test } from "bun:test";
import {
  controlOutputPayload,
  renderPaneSnapshot,
  terminalInputTokens,
} from "./rmux-control-helpers";

describe("renderPaneSnapshot", () => {
  test("clears client history before rendering the visible screen", () => {
    const frame = renderPaneSnapshot("top\nbottom\n", "2:1", 3, false);
    expect(frame).toBe(
      "\x1b[?25l\x1b[0m\x1b[H\x1b[J\x1b[3J" +
        "\x1b[1;1H\x1b[2Ktop\x1b[0m" +
        "\x1b[2;1H\x1b[2Kbottom\x1b[0m" +
        "\x1b[3;1H\x1b[2K\x1b[0m" +
        "\x1b[2;3H\x1b[?25h",
    );
  });

  test("streams history as scrolling lines before the positioned screen", () => {
    const frame = renderPaneSnapshot("screen\n", "0:0", 2, false, "old-1\nold-2\n");
    expect(frame).toBe(
      "\x1b[?25l\x1b[0m\x1b[H\x1b[J\x1b[3J" +
        "old-1\x1b[0m\r\nold-2\x1b[0m\r\n" +
        "\r\n" + // rows - 1 filler newlines push history above the viewport
        "\x1b[1;1H\x1b[2Kscreen\x1b[0m" +
        "\x1b[2;1H\x1b[2K\x1b[0m" +
        "\x1b[1;1H\x1b[?25h",
    );
  });

  test("ignores history on the alternate screen", () => {
    const frame = renderPaneSnapshot("tui\n", "0:0", 1, true, "old\n");
    expect(frame).not.toContain("old");
    expect(frame).not.toContain("\x1b[3J");
    expect(frame).toStartWith("\x1b[?1049h");
  });

  test("restores SGR mouse reporting for alternate-screen terminal applications", () => {
    const frame = renderPaneSnapshot("tui\n", "0:0", 1, true, "", {
      standard: true,
      button: false,
      all: false,
      utf8: false,
      sgr: true,
    });

    expect(frame).toStartWith(
      "\x1b[?1049h" +
        "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1000h" +
        "\x1b[?1005l\x1b[?1006l\x1b[?1006h",
    );
  });

  test("clears stale xterm mouse reporting when the pane disabled it", () => {
    const frame = renderPaneSnapshot("prompt\n", "0:0", 1, false, "", {
      standard: false,
      button: false,
      all: false,
      utf8: false,
      sgr: false,
    });

    expect(frame).toStartWith("\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l");
  });

  test("empty history renders no filler newlines", () => {
    const frame = renderPaneSnapshot("screen\n", "0:0", 2, false, "");
    expect(frame).not.toContain("\r\n");
  });
});

describe("controlOutputPayload", () => {
  // Wire lines below are captured verbatim from `rmux -C attach-session`:
  // payloads escape control bytes as \ooo but contain literal spaces.
  test("keeps the full payload when it contains spaces", () => {
    expect(controlOutputPayload("%output %0 hello world with spaces\\015\\012")?.toString()).toBe(
      "hello world with spaces\r\n",
    );
  });

  test("keeps ANSI erase/cursor-up prefixes glued to the first word", () => {
    expect(
      controlOutputPayload("%output %0 \\033[2K\\033[1A up and clear\\015\\012")?.toString(),
    ).toBe("\x1b[2K\x1b[1A up and clear\r\n");
  });

  test("preserves leading spaces in the payload", () => {
    expect(controlOutputPayload("%output %0  hel")?.toString()).toBe(" hel");
  });

  test("preserves a payload that is a single space", () => {
    expect(controlOutputPayload("%output %0  ")?.toString()).toBe(" ");
  });

  test("skips the age field of extended output", () => {
    expect(controlOutputPayload("%extended-output %0 104 \\033[2K up")?.toString()).toBe(
      "\x1b[2K up",
    );
  });

  test("ignores other control notifications", () => {
    expect(controlOutputPayload("%session-changed $0 probe")).toBeUndefined();
    expect(controlOutputPayload("%exit")).toBeUndefined();
  });
});

describe("terminalInputTokens", () => {
  test("maps normal cursor key sequences", () => {
    expect(terminalInputTokens("\x1b[A\x1b[B\x1b[C\x1b[D")).toEqual([
      { literal: "\x1b[A" },
      { literal: "\x1b[B" },
      { literal: "\x1b[C" },
      { literal: "\x1b[D" },
    ]);
  });

  test("passes CSI-u shift+enter through as a literal", () => {
    expect(terminalInputTokens("\x1b[13;2u")).toEqual([{ literal: "\x1b[13;2u" }]);
    expect(terminalInputTokens("one\x1b[13;2utwo")).toEqual([
      { literal: "one" },
      { literal: "\x1b[13;2u" },
      { literal: "two" },
    ]);
  });

  test("preserves bracketed paste delimiters around multiline text", () => {
    expect(terminalInputTokens("\x1b[200~first paragraph\r\rsecond paragraph\x1b[201~")).toEqual([
      { literal: "\x1b[200~" },
      { literal: "first paragraph" },
      { key: "C-m" },
      { key: "C-m" },
      { literal: "second paragraph" },
      { literal: "\x1b[201~" },
    ]);
  });

  test("passes SGR mouse frames through so alternate-screen CLIs can scroll", () => {
    const wheelUp = "\x1b[<64;120;24M";
    const wheelDown = "\x1b[<65;120;24M";
    const release = "\x1b[<0;120;24m";
    expect(terminalInputTokens(`${wheelUp}${wheelDown}${release}`)).toEqual([
      { literal: wheelUp },
      { literal: wheelDown },
      { literal: release },
    ]);
  });

  test("still drops unrecognized CSI sequences", () => {
    expect(terminalInputTokens("a\x1b[13;5ub")).toEqual([{ literal: "a" }, { literal: "b" }]);
    expect(terminalInputTokens("a\x1b[<64;120Mb")).toEqual([{ literal: "a" }, { literal: "b" }]);
  });

  test("maps application cursor key sequences", () => {
    expect(terminalInputTokens("\x1bOA\x1bOB\x1bOC\x1bOD\x1bOH\x1bOF")).toEqual([
      { literal: "\x1bOA" },
      { literal: "\x1bOB" },
      { literal: "\x1bOC" },
      { literal: "\x1bOD" },
      { literal: "\x1bOH" },
      { literal: "\x1bOF" },
    ]);
  });
});
