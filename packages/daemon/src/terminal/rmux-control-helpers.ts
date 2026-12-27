import { execFileSync } from "node:child_process";
import { commandPath } from "../system/commands";

export function rmuxEndpointForSession(sessionId: string) {
  const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "-");
  return {
    socketName: `agent-canvas-${safeId}`,
    sessionName: `agent-canvas-${safeId}`,
  };
}

export function decodeTmuxOctalPayload(payload: string) {
  const bytes: number[] = [];
  for (let index = 0; index < payload.length; index += 1) {
    const char = payload[index];
    if (char === "\\" && /^[0-7]{3}$/.test(payload.slice(index + 1, index + 4))) {
      bytes.push(Number.parseInt(payload.slice(index + 1, index + 4), 8));
      index += 3;
      continue;
    }
    bytes.push(char.charCodeAt(0));
  }
  return Buffer.from(bytes);
}

// Payload octal escaping covers control bytes only, not spaces, so field
// separators must be matched as exactly one space to keep the payload intact.
const OUTPUT_LINE = /^%output \S+ (.*)$/;
const EXTENDED_OUTPUT_LINE = /^%extended-output \S+ \S+ (.*)$/;

export function controlOutputPayload(line: string) {
  const match = OUTPUT_LINE.exec(line) ?? EXTENDED_OUTPUT_LINE.exec(line);
  if (!match) return undefined;
  return decodeTmuxOctalPayload(match[1]);
}

export type PaneMouseModes = {
  standard: boolean;
  button: boolean;
  all: boolean;
  utf8: boolean;
  sgr: boolean;
};

export function renderPaneSnapshot(
  capture: string,
  cursor: string,
  rows: number,
  alternate: boolean,
  history = "",
  mouseModes?: PaneMouseModes,
) {
  const lines = captureLines(capture);
  // Scrollback: stream history as ordinary scrolling lines, then push it
  // fully above the viewport so the absolutely-positioned screen rows below
  // land on a blank viewport instead of overwriting visible history.
  const historyLines = alternate ? [] : captureLines(history);

  let frame = `${alternate ? "\x1b[?1049h" : ""}${renderMouseModes(mouseModes)}\x1b[?25l\x1b[0m\x1b[H\x1b[J`;
  // A snapshot replaces history too. Clearing only the viewport leaves the
  // previous history in Ghostty, so every resize/reconnect/resync appends a
  // second copy. Even an empty capture must discard stale client scrollback.
  // Alternate-screen snapshots must leave the primary history alone.
  if (!alternate) frame += "\x1b[3J";
  if (historyLines.length) {
    frame += historyLines.map((line) => `${line}\x1b[0m\r\n`).join("");
    frame += "\r\n".repeat(Math.max(0, rows - 1));
  }
  for (let row = 0; row < rows; row += 1) {
    frame += `\x1b[${row + 1};1H\x1b[2K${lines[row] ?? ""}\x1b[0m`;
  }

  const [cursorX, cursorY] = cursor.split(":").map((value) => Number.parseInt(value, 10));
  if (Number.isFinite(cursorX) && Number.isFinite(cursorY)) {
    frame += `\x1b[${cursorY + 1};${cursorX + 1}H\x1b[?25h`;
  } else {
    frame += "\x1b[1;1H\x1b[?25h";
  }
  return frame;
}

function renderMouseModes(modes?: PaneMouseModes) {
  if (!modes) return "";
  // Reset every mutually-exclusive tracking and encoding mode before restoring
  // the pane's active modes. This also clears stale xterm state when a resize
  // snapshot is painted after the terminal application disabled mouse input.
  let sequence = "\x1b[?1000l\x1b[?1002l\x1b[?1003l";
  if (modes.standard) sequence += "\x1b[?1000h";
  else if (modes.button) sequence += "\x1b[?1002h";
  else if (modes.all) sequence += "\x1b[?1003h";
  sequence += "\x1b[?1005l\x1b[?1006l";
  if (modes.utf8) sequence += "\x1b[?1005h";
  if (modes.sgr) sequence += "\x1b[?1006h";
  return sequence;
}

function captureLines(capture: string) {
  if (!capture) return [];
  const lines = capture.replace(/\r/g, "").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

export function shellCommand(args: string[]) {
  return args.map(shellArg).join(" ");
}

function shellArg(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function controlArg(value: string) {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export const SHIFT_ENTER_SEQUENCE = "\x1b[13;2u";
export const BRACKETED_PASTE_START = "\x1b[200~";
export const BRACKETED_PASTE_END = "\x1b[201~";

export function terminalInputTokens(text: string) {
  const tokens: Array<{ literal?: string; key?: string }> = [];
  let literal = "";
  const flush = () => {
    if (!literal) return;
    tokens.push({ literal });
    literal = "";
  };

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next3 = text.slice(index, index + 3);
    const sgrMouse = /^\x1b\[<\d+;\d+;\d+[Mm]/.exec(text.slice(index));
    if (sgrMouse) {
      // Full-screen agent CLIs use the alternate screen, which intentionally
      // has no xterm scrollback. When they enable SGR mouse reporting, wheel
      // and trackpad gestures arrive here as mouse frames and must reach the
      // application so it can scroll its own transcript.
      flush();
      tokens.push({ literal: sgrMouse[0] });
      index += sgrMouse[0].length - 1;
    } else if (next3 === "\x1b[A" || next3 === "\x1bOA") {
      flush();
      tokens.push({ literal: next3 });
      index += 2;
    } else if (next3 === "\x1b[B" || next3 === "\x1bOB") {
      flush();
      tokens.push({ literal: next3 });
      index += 2;
    } else if (next3 === "\x1b[C" || next3 === "\x1bOC") {
      flush();
      tokens.push({ literal: next3 });
      index += 2;
    } else if (next3 === "\x1b[D" || next3 === "\x1bOD") {
      flush();
      tokens.push({ literal: next3 });
      index += 2;
    } else if (next3 === "\x1b[H" || next3 === "\x1bOH") {
      flush();
      tokens.push({ literal: next3 });
      index += 2;
    } else if (next3 === "\x1b[F" || next3 === "\x1bOF") {
      flush();
      tokens.push({ literal: next3 });
      index += 2;
    } else if (next3 === "\x1b[Z") {
      flush();
      tokens.push({ literal: next3 });
      index += 2;
    } else if (text.startsWith(SHIFT_ENTER_SEQUENCE, index)) {
      // CSI-u Shift+Enter: both Claude Code and Codex insert a newline for
      // this, so it must survive the generic CSI filter below.
      flush();
      tokens.push({ literal: SHIFT_ENTER_SEQUENCE });
      index += SHIFT_ENTER_SEQUENCE.length - 1;
    } else if (
      text.startsWith(BRACKETED_PASTE_START, index) ||
      text.startsWith(BRACKETED_PASTE_END, index)
    ) {
      // xterm wraps multiline clipboard input in these delimiters. Preserve
      // them so returns inside the paste insert lines instead of submitting
      // the first paragraph to the interactive agent.
      flush();
      const sequence = text.startsWith(BRACKETED_PASTE_START, index)
        ? BRACKETED_PASTE_START
        : BRACKETED_PASTE_END;
      tokens.push({ literal: sequence });
      index += sequence.length - 1;
    } else if (
      char === "\x1b" &&
      text[index + 1] === "[" &&
      /^[1-8]~$/.test(text.slice(index + 2, index + 4))
    ) {
      flush();
      const key = text[index + 2];
      const keyNames: Record<string, string> = {
        "1": "\x1b[1~",
        "3": "\x1b[3~",
        "4": "\x1b[4~",
        "5": "\x1b[5~",
        "6": "\x1b[6~",
        "7": "\x1b[7~",
        "8": "\x1b[8~",
      };
      const sequence = keyNames[key];
      if (sequence) tokens.push({ literal: sequence });
      index += 3;
    } else if (char === "\x1b" && text[index + 1] === "]") {
      flush();
      const bel = text.indexOf("\u0007", index + 2);
      const st = text.indexOf("\x1b\\", index + 2);
      const end = bel === -1 ? st : st === -1 ? bel : Math.min(bel, st + 1);
      if (end === -1) return tokens;
      index = end;
    } else if (char === "\x1b" && text[index + 1] === "P") {
      flush();
      const end = text.indexOf("\x1b\\", index + 2);
      if (end === -1) return tokens;
      index = end + 1;
    } else if (char === "\x1b" && text[index + 1] === "[") {
      flush();
      let end = index + 2;
      while (end < text.length && !/[\x40-\x7e]/.test(text[end])) end += 1;
      if (end >= text.length) return tokens;
      index = end;
    } else if (char === "\x1b") {
      flush();
      tokens.push({ key: "Escape" });
    } else if (char === "\r" || char === "\n") {
      flush();
      // rmux's named Enter/raw 0x0d paths can leave Claude Code's full-screen
      // composer visibly populated but unsubmitted. C-m is the reliable tmux
      // key spelling for the carriage-return event expected by the TUI.
      tokens.push({ key: "C-m" });
    } else if (char === "\x03") {
      flush();
      tokens.push({ key: "C-c" });
    } else if (char === "\t") {
      flush();
      tokens.push({ key: "Tab" });
    } else if (char === "\x7f" || char === "\b") {
      flush();
      tokens.push({ key: "BSpace" });
    } else if (char >= "\x01" && char <= "\x1a") {
      flush();
      tokens.push({ key: `C-${String.fromCharCode(char.charCodeAt(0) + 96)}` });
    } else {
      literal += char;
    }
  }
  flush();
  return tokens;
}

export function requireRmuxPath() {
  const rmuxPath = commandPath("rmux");
  if (!rmuxPath)
    throw new Error("RMUX terminal backend requested, but rmux is not available on PATH.");
  const capabilities = rmuxCapabilities(rmuxPath);
  const required = ["stream.attach", "stream.attach.resize_geometry", "stream.control"];
  const missing = required.filter((capability) => !capabilities.includes(capability));
  if (missing.length) {
    throw new Error(
      `RMUX terminal backend is missing required capabilities: ${missing.join(", ")}`,
    );
  }
  return rmuxPath;
}

function rmuxCapabilities(rmuxPath: string) {
  const output = execFileSync(rmuxPath, ["capabilities", "--json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const parsed = JSON.parse(output) as { capabilities?: unknown };
  return Array.isArray(parsed.capabilities)
    ? parsed.capabilities.filter(
        (capability): capability is string => typeof capability === "string",
      )
    : [];
}
