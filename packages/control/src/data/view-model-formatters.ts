import type { RuntimeAdapter } from "@agent-canvas/shared";

export const runtimeAdapterLabels: Record<RuntimeAdapter, string> = {
  "claude-code": "claude",
  "codex-cli": "codex",
  cursor: "cursor", grok: "grok", antigravity: "antigravity", opencode: "opencode", acp: "acp",
};

export function relativeTime(iso: string, referenceTime = Date.now()) {
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return "now";
  const seconds = Math.max(0, Math.floor((referenceTime - timestamp) / 1000));
  if (seconds < 60) return `${Math.max(1, seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  return `${Math.floor(days / 7)}w`;
}
