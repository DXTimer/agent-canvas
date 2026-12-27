export type SourceControlHostKind =
  | "github"
  | "gitlab"
  | "forgejo"
  | "gitea"
  | "bitbucket"
  | "azure-devops";
export interface SourceControlRepository {
  kind: SourceControlHostKind;
  host: string;
  /** owner/name; GitLab supports nested groups; Azure uses organization/project/repository. */
  repository: string;
}
export interface SourceControlCapabilities {
  diff: boolean;
  checks: boolean;
  comment: boolean;
  inlineComment: boolean;
  reviewVerdicts: Array<"approve" | "request-changes">;
  editMetadata: boolean;
  mergeMethods: Array<"merge" | "squash" | "rebase">;
  actions: SourceControlPullRequestAction[];
  labels: boolean;
  requestReviewers: boolean;
  reviewerCandidates: boolean;
  replies: boolean;
  createPullRequest: boolean;
  viewedFiles: "local" | "host";
  reactions: boolean;
  editComments: boolean;
  updateMethods: Array<"merge" | "rebase">;
  stacks: boolean;
  search: boolean;
  resolveThreads: boolean;
  /** Provider integration acceptance is distinct from implementation coverage. */
  realHostAcceptance: "pending" | "verified";
}
export type SourceControlPullRequestAction =
  | "close"
  | "reopen"
  | "draft"
  | "ready"
  | "enable-auto-merge"
  | "disable-auto-merge"
  | "revert"
  | "approve-workflows";
export interface SourceControlActor {
  id: string;
  name: string;
}
export interface SourceControlLabel {
  id: string;
  name: string;
}
export interface SourceControlComment {
  id: string;
  body: string;
  author?: string;
  url?: string;
  /** Defined only when the host allows replying to this exact comment/thread. */
  replyParentId?: string;
  threadId?: string;
  resolved?: boolean;
  reactionSubjectId?: string;
  editId?: string;
  commentKind?: "issue" | "review" | "review-summary";
  path?: string;
  line?: number;
}
export interface SourceControlPullRequest {
  repository: SourceControlRepository;
  number: number;
  url: string;
  title: string;
  body: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  headRef: string;
  baseRef: string;
  headSha: string;
  baseSha?: string;
  author?: string;
  updatedAt: string;
}
export interface SourceControlCheck {
  name: string;
  state: "pending" | "success" | "failure" | "unknown";
  url?: string;
}
export interface SourceControlPage<T> {
  items: T[];
  truncated?: boolean;
  nextPage?: number;
}
export interface SourceControlReviewInput {
  body: string;
  verdict?: "approve" | "request-changes";
  /** Writes must refer to the revision that was reviewed. */
  expectedHeadSha: string;
  inline?: { path: string; line: number; side: "old" | "new" };
}
export interface SourceControlPullRequestDetail {
  pullRequest: SourceControlPullRequest;
  capabilities: SourceControlCapabilities;
}

export interface SourceControlStack {
  number: number;
  url: string;
  base: string;
  layers: Array<{
    number: number;
    title: string;
    headRef: string;
    headSha: string;
    state: "open" | "closed" | "merged";
    draft: boolean;
  }>;
}
export interface SourceControlStackAction {
  stackNumber: number;
  action: "merge" | "rebase";
  mergeMethod?: "merge" | "squash" | "rebase";
  expectedHeadSha: string;
  expectedStackHeads: Array<{ number: number; headSha: string }>;
}

export interface SourceControlReaction {
  content: string;
  count: number;
  viewerHasReacted?: boolean;
}
