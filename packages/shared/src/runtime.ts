export type RuntimeAdapter =
  | "claude-code"
  | "codex-cli"
  | "cursor"
  | "grok"
  | "antigravity"
  | "opencode"
  | "acp";

/** Supported runtime kinds. Retired kinds remain in RuntimeAdapter for stored history. */
export const RUNTIME_ADAPTERS: readonly RuntimeAdapter[] = ["claude-code", "codex-cli", "opencode"];

export const RUNTIME_ADAPTER_LABELS: Record<RuntimeAdapter, string> = {
  "claude-code": "Claude Code",
  "codex-cli": "Codex",
  cursor: "Cursor",
  grok: "Grok",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  acp: "Custom ACP",
};
