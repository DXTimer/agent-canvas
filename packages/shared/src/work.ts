import type {
  AttentionItemRecord,
  SessionLaunchPhase,
  SessionRecord,
  PendingProviderRequest,
} from "./sessions";
export type WorkKind = "session" | "launch";
export type WorkQuery = {
  hostId?: string;
  contextId?: string;
  kind?: WorkKind;
  needsAttention?: boolean;
  limit?: number;
  cursor?: string;
};
export type WorkReportQuery = {
  reportId?: string;
  reportOffset?: number;
  reportLimit?: number;
};
export type WorkReportPage = {
  id: string;
  turnId: string;
  createdAt: string;
  text: string;
  offset: number;
  totalChars: number;
  nextOffset: number | null;
  offsetUnit: "utf16";
};
export type WorkInspectQuery = Omit<WorkQuery, "kind" | "limit" | "cursor" | "needsAttention"> &
  WorkReportQuery & {
    id: string;
  };
export type WorkLink = { label: string; href: string };
export type WorkLaunch = { id: string; phase: SessionLaunchPhase; updatedAt: string };
export type WorkEvidence = {
  observedAt: string;
  reports: {
    items: {
      id: string;
      sessionId: string;
      runId: string;
      turnId: string;
      createdAt: string;
      excerpt: string;
      truncated: boolean;
      href: string;
    }[];
    truncated: boolean;
  };
  references: {
    items: {
      id: string;
      runId: string;
      kind: string;
      title: string;
      contentRef: string;
      createdAt: string;
      truncated: boolean;
      href: string;
    }[];
    truncated: boolean;
    explanation: string;
  };
  usage: {
    items: {
      id: string;
      source: string;
      scope: string;
      relation: string;
      timestamp: string;
      totalTokens: number;
      totalCostUsd: number | null;
      href: string;
    }[];
    truncated: boolean;
    completeness: "unknown";
    explanation: string;
  };
  verification: { status: "not_recorded"; explanation: string };
};
export type WorkItem = {
  agentRole?: "worker" | "unknown";
  relationshipIssues?: string[];
  evidence?: WorkEvidence;
  id: string;
  kind: WorkKind;
  title: string;
  titleTruncated: boolean;
  relationship: "discovered" | "delegated";
  hostId: string;
  contextId: string;
  observedAt: string;
  session: Pick<SessionRecord, "id" | "title" | "status" | "updatedAt"> | null;
  launch: WorkLaunch | null;
  launches: { items: WorkLaunch[]; truncated: boolean };
  runtime: { state: "unknown"; observedAt: string; reason: string };
  latestReport: { id: string; createdAt: string; excerpt: string; truncated: boolean } | null;
  /** An explicitly requested page of an identified canonical worker report. */
  report?: WorkReportPage;
  attention: {
    items: WorkAttentionItem[];
    truncated: boolean;
  };
  workRuns: { items: { id: string; status: string }[]; truncated: boolean };
  contradictions: string[];
  missing: string[];
  links: WorkLink[];
};
export type WorkDecisions = Pick<WorkItem, "id" | "title" | "hostId" | "session" | "attention"> & {
  providerSessions: { id: string }[];
};

type HostHumanActionTarget = {
  id: string;
  hostId: string;
  workId: string;
  title: string;
};
export type HostHumanAction = HostHumanActionTarget &
  (
    | { kind: "provider_approval" | "provider_input"; providerRequest: PendingProviderRequest }
    | {
        /** A workflow run step waiting for a person's decision. */
        kind: "workflow_decision";
        workflow: {
          workflowId: string;
          workflowTitle: string;
          runId: string;
          decisionId: string;
          stepId: string;
          question: string;
          inputSchema: Record<string, unknown>;
          outcomes: readonly import("./workflow-authoring").WorkflowDecisionOutcome[];
        };
      }
  );

export type HostHumanActions = {
  hostId: string;
  observedAt: string;
  status: "complete" | "incomplete";
  /** Null when any source could not be read. Items then contain only known actions. */
  count: number | null;
  items: HostHumanAction[];
  staleProviderCount: number;
  issues: { source: string; message: string }[];
};

export type WorkSummary = {
  /** Report identity only; report text remains an on-demand inspection read. */
  latestReport?: { id: string; createdAt: string; stopReason: string } | null;
  id: string;
  kind: WorkKind;
  title: string;
  titleTruncated: boolean;
  relationship: "discovered" | "delegated";
  agentRole: "worker" | "unknown";
  relationshipIssues: string[];
  hostId: string;
  contextId: string;
  observedAt: string;
  session:
    | (Pick<SessionRecord, "id" | "title" | "status" | "updatedAt"> & {
        titleTruncated: boolean;
      })
    | null;
  latestLaunch:
    | (WorkLaunch & {
        message: string;
        messageTruncated: boolean;
        error: string | null;
        errorTruncated: boolean;
      })
    | null;
  runtime: { state: "unknown"; observedAt: string; reason: string };
  needsAttention: boolean;
  attention: {
    items: {
      id: string;
      type: AttentionItemRecord["type"];
      title: string;
      titleTruncated: boolean;
    }[];
    truncated: boolean;
  };
  contradictions: string[];
  missing: string[];
  links: WorkLink[];
};
export type WorkPage = {
  hostId: string;
  items: WorkSummary[];
  nextCursor: string | null;
  observedAt: string;
  detailHint: string;
};

export type WorkAttentionItem = {
  id: string;
  hostId: string;
  type: AttentionItemRecord["type"];
  sessionId: string | null;
  nodeId: string | null;
  title: string;
  body?: string;
  suggestedActions?: string[];
  createdAt: string;
  state: "open" | "resolved" | "superseded";
  links: WorkLink[];
};
