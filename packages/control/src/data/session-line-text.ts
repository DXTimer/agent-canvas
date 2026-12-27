import type { NormalizedEventRecord } from "@agent-canvas/shared";

const lineColors: Record<NormalizedEventRecord["level"], string> = {
  debug: "#6f6f78",
  info: "#8e8e98",
  warning: "#e3a008",
  error: "#cf6f6a",
};

export function shortText(text: string, max = 72) {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= max) return compact;
  return `${compact.slice(0, max - 1)}…`;
}

function hasTerminalControl(text: string) {
  return /[\x00-\x08\x0b-\x1f\x7f]|\x1b/.test(text);
}

function cleanTerminalText(text: string) {
  return text
    .replace(/\ufffd[^\u0007]*(\u0007q?|\x1b\\)/g, "")
    .replace(/(\x1b\[\?2026[hl])q(?=\x1b|$)/g, "$1")
    .replace(/\x1b\][^\u0007]*(\u0007|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[()][A-Za-z0-9]/g, "")
    .replace(/\x1b[78=>]/g, "")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function sessionLineText(event: NormalizedEventRecord) {
  const summary = cleanTerminalText(event.summary) || event.summary;
  if (!event.body) return summary;
  if (hasTerminalControl(event.body)) return summary;

  const body = cleanTerminalText(event.body);
  if (!body || body === summary) return summary;
  return `${summary}: ${shortText(body, 96)}`;
}

export function sessionLineVM(event: NormalizedEventRecord) {
  return {
    t: sessionLineText(event),
    c: lineColors[event.level],
  };
}
