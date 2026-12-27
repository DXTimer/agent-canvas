import { defineRoute } from "./api-routes";
import type {
  ReviewCheckpoint,
  ReviewDiffInput,
  ReviewLineComment,
  ReviewRestoreInput,
  ReviewSnapshot,
} from "./code-review";
import type {
  SourceControlCheck,
  SourceControlPage,
  SourceControlPullRequest,
  SourceControlPullRequestDetail,
  SourceControlReviewInput,
} from "./source-control";

type Session = { sessionId: string };
type Pull = Session & { number: string };
const review = "/api/sessions/:sessionId/review";
const source = "/api/sessions/:sessionId/source-control";
export const CODE_REVIEW_ROUTES = {
  diff: defineRoute<
    Session,
    void,
    Omit<ReviewDiffInput, "sessionId">,
    { snapshot: ReviewSnapshot }
  >("POST", `${review}/diff`),
  checkpoints: defineRoute<Session, void, void, { checkpoints: ReviewCheckpoint[] }>(
    "GET",
    `${review}/checkpoints`,
  ),
  comments: defineRoute<Session, { snapshotId?: string }, void, { comments: ReviewLineComment[] }>(
    "GET",
    `${review}/comments`,
  ),
  comment: defineRoute<
    Session,
    void,
    Omit<ReviewLineComment, "id" | "sessionId" | "createdAt">,
    { comment: ReviewLineComment }
  >("POST", `${review}/comments`),
  restore: defineRoute<
    Session,
    void,
    Omit<ReviewRestoreInput, "sessionId">,
    { restored: true; checkpoint: ReviewCheckpoint; backup: ReviewCheckpoint }
  >("POST", `${review}/restore`),
} as const;
export const SOURCE_CONTROL_ROUTES = {
  pullRequests: defineRoute<
    Session,
    { page?: number; headRef?: string },
    void,
    SourceControlPage<SourceControlPullRequest>
  >("GET", `${source}/pull-requests`),
  pullRequest: defineRoute<Pull, void, void, SourceControlPullRequestDetail>(
    "GET",
    `${source}/pull-requests/:number`,
  ),
  diff: defineRoute<
    Pull,
    { headSha?: string },
    void,
    { patch: string; truncated: boolean; headSha: string }
  >("GET", `${source}/pull-requests/:number/diff`),
  checks: defineRoute<Pull, void, void, SourceControlPage<SourceControlCheck>>(
    "GET",
    `${source}/pull-requests/:number/checks`,
  ),
  review: defineRoute<Pull, void, SourceControlReviewInput, { submitted: true }>(
    "POST",
    `${source}/pull-requests/:number/review`,
  ),
} as const;
