import type {
  ClaudeAccountStatus,
  ClaudeProfileFailure,
  ClaudeProfileQuota,
} from "@agent-canvas/shared";
import type { ResolvedClaudeRuntime } from "./claude-profile-config";
import type { ClaudeLoginMetadata } from "./claude-profile-status-policy";

export type ClaudeProbeOutcome<T> =
  | { ok: true; value: T; checkedAt: number }
  | { ok: false; error: ClaudeProfileFailure };
export type ClaudeProfileProbeResult = {
  account: ClaudeProbeOutcome<ClaudeAccountStatus>;
  quota: ClaudeProbeOutcome<ClaudeProfileQuota>;
};
export type ClaudeProfileObservationContext = {
  runtime: ResolvedClaudeRuntime;
  cwd: string;
  login: ClaudeLoginMetadata;
  loginRevision: string;
  environmentRevision?: string;
  settings?: Record<string, unknown>;
};
export type ClaudeProfileProbeInput = Omit<ClaudeProfileObservationContext, "loginRevision"> & {
  signal: AbortSignal;
};
