import type { TerminalInputKey, TerminalInputRequest } from "@agent-canvas/shared";

export function encodeTerminalInput(request: TerminalInputRequest) {
  if (request.key) return terminalKeyBytes(request.key);
  return request.input ?? "";
}

export function isTerminalInputSubmit(request: TerminalInputRequest) {
  if (request.key === "enter" || request.key === "escape" || request.key === "ctrl_c") return true;
  const input = request.input ?? "";
  return input.includes("\r") || input === "\x1b[Z";
}

export function isRawTerminalInputSubmit(input: Buffer | string) {
  const text = Buffer.isBuffer(input) ? input.toString("utf8") : input;
  // Multiline paste carries returns inside bracketed-paste delimiters, but the
  // terminal application inserts those lines without submitting the prompt.
  if (text.includes("\x1b[200~") && text.includes("\x1b[201~")) return false;
  return (
    text.includes("\r") ||
    text.includes("\n") ||
    text.includes("\x03") ||
    text === "\x1b" ||
    text === "\x1b[Z"
  );
}

function terminalKeyBytes(key: TerminalInputKey) {
  switch (key) {
    case "enter":
      return "\r";
    case "escape":
      return "\x1b";
    case "arrow_up":
      return "\x1b[A";
    case "arrow_down":
      return "\x1b[B";
    case "arrow_right":
      return "\x1b[C";
    case "arrow_left":
      return "\x1b[D";
    case "ctrl_c":
      return "\x03";
  }
}

export function describeTerminalInput(request: TerminalInputRequest) {
  if (request.key) return request.key.replace(/_/g, " ");
  const input = request.input ?? "";
  if (input === "1\r") return "1 then Enter";
  if (input === "2\r") return "2 then Enter";
  if (input === "\r") return "Enter";
  return input.replace(/\r/g, " Enter").replace(/\x1b/g, "Escape").slice(0, 80);
}
