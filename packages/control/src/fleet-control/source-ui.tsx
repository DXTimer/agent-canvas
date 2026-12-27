import { Database, FileText, HardDrive, Link2 } from "lucide-react";
import type { DataConnectionKind } from "@agent-canvas/shared";
import type { StatusDotVariant } from "@astryxdesign/core/StatusDot";
import type { SourceStatusTone } from "./source-browser-model";

/** Small presentation helpers shared by Sources and Settings → Connections. */

export function ProviderIcon({ kind, size = 16 }: { kind: DataConnectionKind; size?: number }) {
  if (kind === "local-files" || kind === "uploads") return <HardDrive size={size} />;
  if (kind === "postgresql") return <Database size={size} />;
  return <Link2 size={size} />;
}

export function SourceKindIcon({ kind, size = 15 }: { kind: string; size?: number }) {
  return kind.includes("file") || kind.includes("directory") || kind.includes("image") ? (
    <HardDrive size={size} />
  ) : kind.includes("query") || kind.includes("postgres") ? (
    <Database size={size} />
  ) : (
    <FileText size={size} />
  );
}

export function providerName(kind: DataConnectionKind) {
  const names: Record<DataConnectionKind, string> = {
    uploads: "Uploads",
    "local-files": "Local files",
    postgresql: "PostgreSQL",
    linear: "Linear",
    notion: "Notion",
    posthog: "PostHog",
    "better-stack": "Better Stack",
    "agent-canvas-work": "Agent Canvas work",
  };
  return names[kind];
}

export function connectionStatusLabel(status: string) {
  return status === "active" ? "Connected" : status === "error" ? "Needs attention" : "Turned off";
}

export function sourceToneVariant(tone: SourceStatusTone): StatusDotVariant {
  if (tone === "positive") return "success";
  if (tone === "warning") return "warning";
  if (tone === "danger") return "error";
  return "neutral";
}

export function connectionStatusVariant(status: string): StatusDotVariant {
  return sourceToneVariant(
    status === "active" ? "positive" : status === "error" ? "danger" : "neutral",
  );
}

export function formatBytes(value: number) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  return `${(value / 1024 ** 3).toFixed(1)} GB`;
}

export function formatTimestamp(value: string) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : value;
}

export function relativeTime(value: string) {
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) return value;
  const seconds = Math.max(0, Math.round((Date.now() - time) / 1000));
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  if (seconds < 604800) return `${Math.floor(seconds / 86400)}d ago`;
  return new Date(value).toLocaleDateString();
}

export function errorText(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason);
}
