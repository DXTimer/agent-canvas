import { httpError } from "../http";

export function assertSecretKeyName(key: string) {
  const normalized = key.trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(normalized)) {
    throw httpError(
      400,
      "Secret keys must start with a letter or underscore and use A-Z, 0-9, or underscore.",
    );
  }
  return normalized;
}

function dotenvAssignmentMatch(line: string) {
  return line.match(/^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)(.*)$/);
}

export function dotenvLineKey(line: string) {
  return dotenvAssignmentMatch(line)?.[2];
}

export function formatDotenvValue(value: string) {
  if (value === "") return "";
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `"${value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")}"`;
}

export function rewriteDotenvLine(line: string, key: string, value: string) {
  const match = dotenvAssignmentMatch(line);
  if (!match) return `${key}=${formatDotenvValue(value)}`;
  return `${match[1]}${key}${match[3]}${formatDotenvValue(value)}`;
}

export function splitLinesPreservingFinalNewline(content: string) {
  const hadFinalNewline = content.endsWith("\n");
  const lines = content.split(/\r?\n/);
  if (hadFinalNewline) lines.pop();
  return { lines, hadFinalNewline };
}

export function joinLinesPreservingFinalNewline(lines: string[], hadFinalNewline: boolean) {
  return `${lines.join("\n")}${hadFinalNewline ? "\n" : ""}`;
}
