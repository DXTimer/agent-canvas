import type { RuntimeEvent } from "./provider-runtime";

/** Version advertised by the owning daemon before a client enables rich operations. */
export const CONVERSATION_PROTOCOL_VERSION = 1;
export const COMPOSER_LIMITS = {
  textCharacters: 120_000,
  attachments: 8,
  imageBytes: 10 * 1024 * 1024,
  fileBytes: 50 * 1024 * 1024,
  largePasteBytes: 32 * 1024,
} as const;

export type ConversationAttachment = {
  id?: string;
  type: "image" | "local_image" | "resource";
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
  /** Resolved on the owning host; never accept a client-supplied local path. */
  path?: string;
  url?: string;
  uri?: string;
};

export type ConversationContext = {
  /** Safe dependent image/file records for rich context clipboard transfer. */
  attachments?: Omit<ConversationAttachment, "path" | "uri">[];
  id: string;
  kind: "file" | "skill" | "quote" | "terminal" | "review" | "pull_request" | "preview" | "source";
  label: string;
  text?: string;
  path?: string;
  url?: string;
  revision?: string;
  startLine?: number;
  endLine?: number;
};

/** A bounded, read-only view of context on its owning host. */
export type ConversationContextPreview = {
  kind: "text" | "directory" | "unavailable";
  text?: string;
  message?: string;
  sizeBytes?: number;
  truncated?: boolean;
};

export type StructuredTurnInput = {
  /** Assigned by the owning daemon after validation, never supplied by a client. */
  submissionId?: string;
  /** Daemon-owned provenance, stripped from public inputs. */
  provenance?: {
    kind: "human_text" | "human_speech" | "worker_event";
    objectiveId?: string;
    eventIds?: string[];
  };
  text: string;
  attachments?: ConversationAttachment[];
  contexts?: ConversationContext[];
  skills?: { name: string; path: string }[];
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  mode?: "default" | "plan";
  config?: Record<string, string>;
};

export type ConversationLimits = {
  limits: unknown | null;
  account: unknown | null;
  unavailable: boolean;
  reason?: string;
  observedAt: string | null;
  providerInstanceId?: string;
};

export type ProviderCatalog = {
  models: {
    id: string;
    name: string;
    description?: string;
    reasoningEfforts?: string[];
    serviceTiers?: string[];
  }[];
  skills: { name: string; path: string; description?: string; enabled?: boolean }[];
  commands: { name: string; description?: string; inputHint?: string }[];
  configOptions: {
    id: string;
    name: string;
    category?: string;
    currentValue: string | boolean;
    options?: { value: string; name: string }[];
  }[];
  currentModel?: string;
  currentMode?: string;
  metadata?: Record<string, unknown>;
  capabilities?: {
    structuredInput?: boolean;
    attachments?: boolean;
    skills?: boolean;
    compaction?: boolean;
    planMode?: boolean;
    modelSelection?: boolean;
    steering?: boolean;
    rewind?: boolean;
    feedback?: boolean;
    questionAttachments?: boolean;
  };
};

export type RuntimeUserInputQuestion = {
  id: string;
  header: string;
  question: string;
  isOther?: boolean;
  isSecret?: boolean;
  options?: { label: string; description: string }[];
};

/** Safe durable receipt. Private answers and host-local attachment locations are never recorded. */
export type RuntimeUserInputResponse = {
  /** Transport preview only; the full safe receipt remains available by request ID. */
  truncated?: boolean;
  prompt: string;
  questions: {
    id: string;
    header: string;
    question: string;
    answers: string[];
    isSecret?: boolean;
    attachments?: Omit<ConversationAttachment, "path" | "uri">[];
  }[];
  answeredAt: string;
};

export type ConversationSubmission = {
  providerTurnId?: string;
  id: string;
  sessionId: string;
  input: StructuredTurnInput;
  state: "queued" | "dispatching" | "sent" | "failed" | "delivery_unknown" | "cancelled";
  createdAt: string;
  updatedAt: string;
  error?: string;
};

export type ConversationPage = {
  protocolVersion: number;
  /** Sent-input metadata for user messages on this page, independently of the recent state window. */
  submissions?: ConversationSubmission[];
  /** A compacted, identity-preserving event representation of durable items. */
  events: { sequence: number; firstSequence: number; event: RuntimeEvent }[];
  beforeSequence?: number;
  hasMore: boolean;
  lastSequence: number;
};

export type ConversationState = {
  /** Persisted questions/approvals, including requests older than the current history page. */
  interactionsPending?: boolean;
  /** A persisted active turn must be reconciled with native state after restart. */
  recovery?: { turnId: string; state: "checking" | "unknown"; message: string };
  /** Authoritative active root turn, including when turn_started is outside a history page. */
  activeTurnId?: string;
  operations?: {
    id: string;
    kind: "rewind";
    state: "dispatching" | "delivery_unknown" | "confirmed";
    error?: string;
  }[];
  protocolVersion: number;
  catalog: ProviderCatalog;
  /** Recent submissions plus every pending delivery and the active native turn. */
  submissions: ConversationSubmission[];
};
