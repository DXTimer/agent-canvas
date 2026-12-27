import type { NormalizedEventType } from "@agent-canvas/shared";

export type PtyApprovalPromptKind = "folder_trust" | "external_claude_md_import";

/**
 * One PTY chunk, cleaned and folded once.
 *
 * The classifiers below each used to start from the raw chunk, so a single
 * chunk ran `cleanTerminalText` — nine chained regex passes — two or three
 * times and `toLowerCase` three or four times, all on identical input. A CPU
 * profile of a serving daemon put `toLowerCase` alone at 10% of main-thread
 * self time, entirely from this path, which runs on every chunk of terminal
 * output the daemon forwards.
 *
 * Preparing once and passing the result down is the same shape of fix as
 * hoisting a loop invariant: no classifier changed its mind about anything, it
 * simply stopped recomputing what the one before it had already produced.
 */
export type PreparedTerminalText = {
  /** Escape sequences stripped, whitespace collapsed. Original case. */
  cleaned: string;
  /** `cleaned`, case-folded — what every keyword test matches against. */
  lower: string;
  /**
   * `lower` with everything but letters and digits removed. Full-screen TUIs
   * position each word with cursor-movement escapes, so stripping them can
   * yield "quicksafetycheck" rather than "quick safety check"; the compact form
   * matches either.
   */
  compact: string;
};

export function prepareTerminalText(chunk: string): PreparedTerminalText {
  const cleaned = cleanTerminalText(chunk);
  const lower = cleaned.toLowerCase();
  return { cleaned, lower, compact: lower.replace(/[^a-z0-9]/gu, "") };
}

export function inferPtyApprovalPromptKind(
  text: PreparedTerminalText,
): PtyApprovalPromptKind | undefined {
  const { lower, compact } = text;
  if (
    lower.includes("allow external claude.md file imports") ||
    compact.includes("allowexternalclaudemdfileimports")
  ) {
    return "external_claude_md_import";
  }
  if (
    lower.includes("quick safety check") ||
    lower.includes("i trust this folder") ||
    lower.includes("trust the files in this folder") ||
    compact.includes("quicksafetycheck") ||
    compact.includes("itrustthisfolder") ||
    compact.includes("trustthefilesinthisfolder")
  ) {
    return "folder_trust";
  }
  return undefined;
}

export function inferPtyEventType(text: PreparedTerminalText): NormalizedEventType {
  // Only the folder-trust dialog is a genuine, TUI-only approval that fires no
  // Claude hook, so it is the one PTY heuristic still worth surfacing as an
  // approval/attention signal (without it a session parked on the trust prompt
  // sits at "running" with no badge). The generic "permission"/"approve" and
  // "?"-question heuristics used to mint spurious approval_needed/question types
  // — under --dangerously-skip-permissions the TUI footer ("bypass permissions
  // on") and the model's own questions matched, producing phantom
  // approval_request/user_input_request events that never deduped or cleared.
  // Those now fall through to "progress" (emitted as a soft notice by mapPtyText).
  if (inferPtyApprovalPromptKind(text)) return "approval_needed";
  return "progress";
}

export function summarizeTerminalChunk(text: PreparedTerminalText) {
  const { cleaned } = text;
  if (cleaned.length < 8) return "";
  const terminalChromePattern = new RegExp("^[\\[\\]>0-9;m<u\\s.·*✻✽✶✳✢-]+$");
  if (terminalChromePattern.test(cleaned)) return "";
  if (!/[A-Za-z0-9_]/.test(cleaned)) return "";
  if (!isAttentionWorthyTerminalText(text.lower)) return "";
  return cleaned.slice(0, 180);
}

function isAttentionWorthyTerminalText(lower: string) {
  return (
    lower.includes("quick safety check") ||
    lower.includes("trust this folder") ||
    lower.includes("permission") ||
    lower.includes("approve") ||
    lower.includes("confirm") ||
    lower.includes("resume this session") ||
    lower.includes("session ended") ||
    lower.includes("error") ||
    lower.includes("warning") ||
    lower.includes("mcp") ||
    (lower.includes("?") && /\b(what|why|how|which|should|confirm|clarify)\b/.test(lower))
  );
}

export function cleanTerminalText(chunk: string) {
  return chunk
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
