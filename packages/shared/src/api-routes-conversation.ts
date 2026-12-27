import { defineRoute } from "./api-routes";
import type {
  ConversationAttachment,
  ConversationContext,
  ConversationContextPreview,
  ConversationPage,
  ConversationState,
  ConversationLimits,
  ConversationSubmission,
  StructuredTurnInput,
  RuntimeUserInputResponse,
} from "./conversation";

type Session = { sessionId: string };
type Submission = Session & { submissionId: string };
const root = "/api/sessions/:sessionId/conversation";
export const CONVERSATION_ROUTES = {
  copyAttachment: defineRoute<
    Session & { attachmentId: string },
    void,
    { sourceScope: string },
    { attachment: ConversationAttachment }
  >("POST", `${root}/attachments/:attachmentId/copy`),
  answerReceipt: defineRoute<
    Session & { requestId: string },
    void,
    void,
    { response: RuntimeUserInputResponse }
  >("GET", `${root}/answers/:requestId`),
  state: defineRoute<Session, void, void, ConversationState>("GET", root),
  submission: defineRoute<Submission, void, void, { submission: ConversationSubmission }>(
    "GET",
    `${root}/submissions/:submissionId`,
  ),
  toolOutput: defineRoute<
    Session & { outputId: string },
    { version: number; afterChunk?: number },
    void,
    import("./provider-runtime").ToolOutputPage
  >("GET", `${root}/tool-output/:outputId`),
  history: defineRoute<
    Session,
    { beforeSequence?: number; limit?: number },
    void,
    ConversationPage
  >("GET", `${root}/history`),
  submit: defineRoute<
    Session,
    void,
    { id: string; input: StructuredTurnInput; delivery?: "queue" | "steer" },
    { submission: ConversationSubmission }
  >("POST", `${root}/turns`),
  send: defineRoute<Submission, void, void, { submission: ConversationSubmission }>(
    "POST",
    `${root}/submissions/:submissionId/send`,
  ),
  cancel: defineRoute<Submission, void, void, { submission: ConversationSubmission }>(
    "DELETE",
    `${root}/submissions/:submissionId`,
  ),
  rewind: defineRoute<Session, void, { turns: number; expectedTurnId?: string }, { ok: boolean }>(
    "POST",
    `${root}/rewind`,
  ),
  feedback: defineRoute<
    Session,
    void,
    { classification: string; reason?: string; includeLogs?: boolean },
    { ok: boolean }
  >("POST", `${root}/feedback`),
  limits: defineRoute<Session, void, void, ConversationLimits>("GET", `${root}/limits`),
  interrupt: defineRoute<
    Session,
    void,
    { expectedTurnId: string },
    { ok: true; cancelledSubmissions: ConversationSubmission[] }
  >("POST", `${root}/interrupt`),
  compact: defineRoute<Session, void, void, { ok: boolean }>("POST", `${root}/compact`),
  paths: defineRoute<Session, { query: string }, void, { contexts: ConversationContext[] }>(
    "GET",
    `${root}/paths`,
  ),
  contextPreview: defineRoute<
    Session,
    { kind: "file" | "skill"; path: string },
    void,
    ConversationContextPreview
  >("GET", `${root}/context-preview`),
  pullRequests: defineRoute<Session, { query: string }, void, { contexts: ConversationContext[] }>(
    "GET",
    `${root}/pull-requests`,
  ),
  attachments: defineRoute<Session, { name: string }, void, { attachment: ConversationAttachment }>(
    "POST",
    `${root}/attachments`,
  ),
  attachment: defineRoute<Session & { attachmentId: string }, void, void, never>(
    "GET",
    `${root}/attachments/:attachmentId`,
  ),
  dismissQuestion: defineRoute<Session, void, { requestId: string }, { ok: boolean }>(
    "POST",
    `${root}/questions/dismiss`,
  ),
  answers: defineRoute<
    Session,
    void,
    {
      requestId: string;
      answers: Record<string, string[]>;
      attachments?: Record<string, string[]>;
    },
    { ok: boolean }
  >("POST", `${root}/answers`),
} as const;
