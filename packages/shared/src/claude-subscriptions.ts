/** Cached pool usage stops being actionable after two minutes or its reset. */
export const CLAUDE_SUBSCRIPTION_USAGE_TTL_MS = 120_000;

/** Public account state. OAuth credentials never cross the host boundary. */
export type ClaudeUsageWindow = {
  id: string;
  label: string;
  usedPercent: number;
  resetsAt: string | null;
};

export type ClaudeSubscriptionAccount = {
  id: string;
  email: string;
  organizationId: string;
  label: string;
  subscriptionType: string;
  enabled: boolean;
  active: boolean;
  status: "ready" | "limited" | "unknown" | "login_required";
  windows: ClaudeUsageWindow[];
  checkedAt?: string;
  retryAt?: string;
  message?: string;
};

export type ClaudeSubscriptionsState = {
  protocolVersion: 1;
  hostId: string;
  accounts: ClaudeSubscriptionAccount[];
  automatic: boolean;
  threshold: number;
  phase: "idle" | "watching" | "waiting_for_reset" | "unavailable";
  message: string;
  nextResetAt?: string;
  lastSwitch?: { at: string; from?: string; to: string; reason: "manual" | "limit" | "ssh_login" };
};

export type ClaudeSubscriptionsAction =
  | { action: "refresh" }
  | { action: "capture"; source: "native" | "ssh" }
  | { action: "switch"; accountId: string }
  | { action: "remove"; accountId: string }
  | { action: "account"; accountId: string; enabled: boolean }
  | { action: "configure"; automatic: boolean; threshold: number };
