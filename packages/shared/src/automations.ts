import type { SessionLaunchOptions } from "./sessions";
import type { StructuredTurnInput } from "./conversation";

export type AutomationInputOptions = Pick<
  StructuredTurnInput,
  "reasoningEffort" | "serviceTier" | "config" | "mode"
>;

export type AutomationSchedule =
  | { kind: "interval"; everyMs: number; anchorAt?: string }
  | { kind: "once"; at: string }
  | { kind: "daily" | "weekdays"; time: string; timezone: string }
  | { kind: "weekly"; time: string; timezone: string; dayOfWeek: number }
  | { kind: "cron"; expression: string; timezone: string };

export type AutomationTarget =
  | {
      kind: "job";
      contextId: string;
      projectId?: string;
      providerInstanceId: string;
      providerFingerprint?: string;
      runtimeAdapter: "claude-code" | "codex-cli";
      launchOptions?: SessionLaunchOptions;
      inputOptions?: AutomationInputOptions;
      workspace: "existing" | "worktree";
      baseRef?: string;
      cleanup?: "unchanged" | "retain";
    }
  | { kind: "heartbeat"; sessionId: string; nativeSessionId?: string };

export type AutomationInput = {
  name: string;
  prompt: string;
  target: AutomationTarget;
  schedule: AutomationSchedule;
  precheck?: { command: string; timeoutSeconds?: number };
  missedRuns?: { policy: "skip" | "latest"; graceMinutes?: number };
  maxStarts?: number;
  expiresAt?: string;
  notifications?: "results" | "failures";
  enabled?: boolean;
};

export type AutomationDefinition = Omit<AutomationInput, "enabled"> & {
  id: string;
  hostId: string;
  revision: number;
  status: "active" | "paused" | "completed" | "deleted";
  starts: number;
  nextRunAt?: string;
  pauseReason?: string;
  createdBySessionId?: string;
  createdAt: string;
  updatedAt: string;
};

export type AutomationRunState =
  | "queued"
  | "prechecking"
  | "dispatching"
  | "running"
  | "completed"
  | "skipped"
  | "failed"
  | "cancelled"
  | "needs_attention";

export type AutomationRun = {
  id: string;
  automationId: string;
  hostId: string;
  revision: number;
  source: "schedule" | "manual";
  dueAt: string;
  state: AutomationRunState;
  definition: AutomationDefinition;
  sessionId?: string;
  launchId?: string;
  submissionId?: string;
  providerTurnId?: string;
  execution?: {
    contextId: string;
    providerInstanceId: string;
    runtimeAdapter: "claude-code" | "codex-cli";
    nativeSessionId?: string;
    launchOptions?: SessionLaunchOptions;
    inputOptions?: AutomationInputOptions;
  };
  startedAt?: string;
  completedAt?: string;
  reason?: string;
  precheck?: { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean };
  result?: { outcome: "no_change" | "result" | "needs_attention"; summary?: string };
  cleanup?: { state: "retained" | "queued" | "cleaned"; reason?: string; operationId?: string };
  startingCommit?: string;
  contextId?: string;
  createdAt: string;
  updatedAt: string;
};

export type AutomationsResponse = {
  automations: AutomationDefinition[];
  failures?: Array<{ hostId: string; error: string }>;
};

export type AutomationRunsResponse = { runs: AutomationRun[] };
