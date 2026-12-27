import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const MAX_LINE = 8 * 1024;
const MAX_TAIL = 4 * 1024;

function redact(line: string): string {
  return line
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\b(Bearer|Basic)\s+[^\s,;"']+/gi, "$1 [REDACTED]")
    .replace(
      /(["']?(?:access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|authorization|password|secret|cookie)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}]+)/gi,
      "$1[REDACTED]",
    )
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g,
      "[REDACTED]",
    )
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[REDACTED]@")
    .replace(
      /([?&](?:token|key|secret|code|password|credential|signature)=)[^\s&#]+/gi,
      "$1[REDACTED]",
    );
}

/** Drain stderr continuously; retain only bounded, credential-redacted diagnostics. */
export class CodexStderrTail {
  private pending = "";
  private droppingLine = false;
  private lines: string[] = [];
  push(chunk: unknown): void {
    const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    for (const part of text.split(/(?<=\n)/)) {
      if (!this.droppingLine) {
        this.pending += part;
        if (this.pending.length > MAX_LINE) {
          this.pending = "";
          this.droppingLine = true;
        }
      }
      if (part.endsWith("\n")) {
        this.keep(this.droppingLine ? "[Oversized stderr line omitted]" : this.pending);
        this.pending = "";
        this.droppingLine = false;
      }
    }
  }
  private keep(line: string): void {
    const safe = redact(line).trim();
    if (safe) this.lines.push(safe.length > MAX_TAIL ? "[Oversized stderr line omitted]" : safe);
    while (this.lines.join("\n").length > MAX_TAIL) this.lines.shift();
  }
  text(): string {
    const pending = this.droppingLine
      ? "[Oversized stderr line omitted]"
      : redact(this.pending).trim();
    const lines = [
      ...this.lines,
      ...(pending ? [pending.length > MAX_TAIL ? "[Oversized stderr line omitted]" : pending] : []),
    ];
    while (lines.join("\n").length > MAX_TAIL) lines.shift();
    return lines.join("\n");
  }
}

/** Private opt-in acceptance output only: never publish arbitrary native stderr. */
export function capturePrivateCodexStderr(
  sessionId: string,
  tail: CodexStderrTail,
  directory = process.env.AGENT_CANVAS_PRIVATE_PROVIDER_DIAGNOSTICS,
): void {
  if (!directory || !isAbsolute(directory)) return;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) return;
    writeFileSync(
      join(directory, `codex-${crypto.randomUUID()}.json`),
      JSON.stringify({
        sessionId,
        observedAt: new Date().toISOString(),
        stderr: tail.text(),
      }),
      { flag: "wx", mode: 0o600 },
    );
  } catch {
    // A diagnostic failure must not replace the actual native lifecycle error.
  }
}
