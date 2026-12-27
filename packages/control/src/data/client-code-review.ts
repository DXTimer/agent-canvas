import { CODE_REVIEW_ROUTES } from "@agent-canvas/shared/api-routes";
import type { ReviewDiffInput, ReviewLineComment, SourceControlPullRequestDetail, SourceControlCheck, SourceControlPage, SourceControlRepository } from "@agent-canvas/shared";
import { jsonRequest, routeRequest } from "./client-request";
const source = (sessionId: string) => `/api/sessions/${encodeURIComponent(sessionId)}/source-control`;
export const codeReviewClient = {
  diff: (sessionId: string, input: Omit<ReviewDiffInput, "sessionId">) => routeRequest(CODE_REVIEW_ROUTES.diff, { params: { sessionId }, body: input }),
  checkpoints: (sessionId: string) => routeRequest(CODE_REVIEW_ROUTES.checkpoints, { params: { sessionId } }),
  comments: (sessionId: string, snapshotId: string) => routeRequest(CODE_REVIEW_ROUTES.comments, { params: { sessionId }, query: { snapshotId } }),
  comment: (sessionId: string, comment: Pick<ReviewLineComment, "snapshotId" | "path" | "side" | "line" | "body">) => routeRequest(CODE_REVIEW_ROUTES.comment, { params: { sessionId }, body: comment }),
  restore: (sessionId: string, checkpointId: string, expectedWorktreeTree: string) => routeRequest(CODE_REVIEW_ROUTES.restore, { params: { sessionId }, body: { checkpointId, expectedWorktreeTree } }),
  repository: (sessionId: string) => jsonRequest<{ repository: SourceControlRepository }>(`${source(sessionId)}/repository`),
  pullRequest: (sessionId: string, number: number) => jsonRequest<SourceControlPullRequestDetail>(`${source(sessionId)}/pull-requests/${number}`),
  checks: (sessionId: string, number: number) => jsonRequest<SourceControlPage<SourceControlCheck>>(`${source(sessionId)}/pull-requests/${number}/checks`),
};
