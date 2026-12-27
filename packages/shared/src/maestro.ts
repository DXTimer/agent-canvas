import { z } from "zod";
import { SESSION_RUNTIME_MODES } from "./sessions";

export const MAESTRO_TOOLS = [
  "list_targets",
  "list_work",
  "inspect_work",
  "preflight_task",
  "delegate_task",
  "follow_up_work",
  "stop_work",
  "ask_clarification",
  "set_objective_state",
  "speak",
] as const;
export const maestroConfigurationSchema = z
  .object({
    providerInstanceId: z.string().min(1).max(200),
    model: z.string().min(1).max(200),
    workerProviderInstanceId: z.string().min(1).max(200).optional(),
    workerModel: z.string().min(1).max(200).optional(),
    workerRuntimeMode: z.enum(SESSION_RUNTIME_MODES).optional(),
  })
  .strict();
export type MaestroConfiguration = z.infer<typeof maestroConfigurationSchema>;
export type MaestroConversation = {
  sessionId: string;
  hostId: string;
  ownerId: string;
  state: "active" | "draining" | "archived";
  epoch: number;
  capabilityId?: string;
  currentObjectiveId?: string;
  automaticTurns: number;
  lastSubmissionId?: string;
  configuration: MaestroConfiguration;
  createdAt: string;
  providerKind?: import("./runtime").RuntimeAdapter;
};
export type MaestroObjective = {
  id: string;
  sessionId: string;
  ownerId: string;
  sourceSubmissionId: string;
  text: string;
  state: "active" | "paused" | "completed";
  pauseReason?: "automatic_limit" | "human_input" | "worker_input";
  waitingFor?: { sessionId: string; requestIds: string[] };
  refinements?: { submissionId: string; text: string; timestamp: string }[];
  continuedInto?: string;
  workSessionIds: string[];
  controlSessionIds: string[];
  createdAt: string;
  note?: string;
  eventSequences?: Record<string, number>;
};
export type MaestroOperation = {
  id: string;
  sessionId: string;
  objectiveId: string;
  epoch: number;
  kind: "launch" | "follow_up" | "stop";
  payload: Record<string, unknown>;
  state: "prepared" | "accepted" | "applied" | "delivery_unknown";
  receipt?: unknown;
  createdAt: string;
};
export type MaestroVoiceLease = {
  id: string;
  sessionId: string;
  clientId: string;
  expiresAt: string;
};
export type MaestroUtterance = {
  id: string;
  sessionId: string;
  epoch: number;
  leaseId: string;
  text: string;
  state: "pending" | "started" | "completed" | "interrupted" | "error";
  createdAt: string;
  error?: string;
};
export type MaestroSnapshot = {
  conversation: MaestroConversation | null;
  archives: MaestroConversation[];
  objectives: MaestroObjective[];
  operations: MaestroOperation[];
  voiceLease?: MaestroVoiceLease;
  utterances: MaestroUtterance[];
};
