import { CONVERSATION_ROUTES } from "@agent-canvas/shared/api-routes";
import type { StructuredTurnInput } from "@agent-canvas/shared";
import { routeRequest } from "./client-request";

export const conversationClient = {
  submission: (sessionId: string, submissionId: string) => routeRequest(CONVERSATION_ROUTES.submission, { params: { sessionId, submissionId }, init: { cache: "no-store" } }),
  copyAttachment: (sessionId: string, attachmentId: string, sourceScope: string) => routeRequest(CONVERSATION_ROUTES.copyAttachment, { params: { sessionId, attachmentId }, body: { sourceScope } }),
  interrupt:(sessionId:string,expectedTurnId:string)=>routeRequest(CONVERSATION_ROUTES.interrupt,{params:{sessionId},body:{expectedTurnId}}),
  answerReceipt: (sessionId:string,requestId:string)=>routeRequest(CONVERSATION_ROUTES.answerReceipt,{params:{sessionId,requestId}}),
  state: (sessionId: string) => routeRequest(CONVERSATION_ROUTES.state, { params: { sessionId }, init: { cache: "no-store" } }),
  toolOutput: (sessionId: string, outputId: string, version: number, afterChunk?: number) => routeRequest(CONVERSATION_ROUTES.toolOutput, { params: { sessionId, outputId }, query: { version, afterChunk }, init: { cache: "no-store" } }),
  history: (sessionId: string, beforeSequence?: number) => routeRequest(CONVERSATION_ROUTES.history, { params: { sessionId }, query: { beforeSequence, limit: 100 } }),
  submit: (sessionId: string, input: StructuredTurnInput, delivery: "queue" | "steer", id: string) => routeRequest(CONVERSATION_ROUTES.submit, { params: { sessionId }, body: { id, input, delivery } }),
  send: (sessionId: string, id: string) => routeRequest(CONVERSATION_ROUTES.send, { params: { sessionId, submissionId: id } }),
  cancel: (sessionId: string, id: string) => routeRequest(CONVERSATION_ROUTES.cancel, { params: { sessionId, submissionId: id } }),
  compact: (sessionId: string) => routeRequest(CONVERSATION_ROUTES.compact, { params: { sessionId } }),
  rewind: (sessionId: string, turns: number, expectedTurnId?: string) => routeRequest(CONVERSATION_ROUTES.rewind, { params: { sessionId }, body: { turns, expectedTurnId } }),
  feedback: (sessionId: string, classification: string, reason?: string, includeLogs = false) => routeRequest(CONVERSATION_ROUTES.feedback, { params: { sessionId }, body: { classification, reason, includeLogs } }),
  limits: (sessionId: string) => routeRequest(CONVERSATION_ROUTES.limits, { params: { sessionId }, init: { cache: "no-store" } }),
  paths: (sessionId: string, query: string) => routeRequest(CONVERSATION_ROUTES.paths, { params: { sessionId }, query: { query } }),
  contextPreview: (sessionId: string, kind: "file" | "skill", path: string, signal?: AbortSignal) => routeRequest(CONVERSATION_ROUTES.contextPreview, { params: { sessionId }, query: { kind, path }, init: { signal, cache: "no-store" } }),
  pullRequests: (sessionId: string, query: string) => routeRequest(CONVERSATION_ROUTES.pullRequests, { params: { sessionId }, query: { query } }),
  upload: (sessionId: string, file: File) => routeRequest(CONVERSATION_ROUTES.attachments, { params: { sessionId }, query: { name: file.name }, init: { body: file, headers: { "content-type": file.type || "application/octet-stream" } } }),
  dismissQuestion: (sessionId:string,requestId:string) => routeRequest(CONVERSATION_ROUTES.dismissQuestion,{params:{sessionId},body:{requestId}}),
  answers: (sessionId: string, requestId: string, answers: Record<string, string[]>, attachments?: Record<string, string[]>) => routeRequest(CONVERSATION_ROUTES.answers, { params: { sessionId }, body: { requestId, answers, attachments } }),
};
