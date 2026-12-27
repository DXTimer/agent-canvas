import type { SourceControlReaction, SourceControlStack, SourceControlStackAction, SourceControlActor, SourceControlCapabilities, SourceControlCheck, SourceControlComment, SourceControlLabel, SourceControlPage, SourceControlPullRequest, SourceControlPullRequestAction, SourceControlPullRequestDetail, SourceControlRepository, SourceControlReviewInput } from "@agent-canvas/shared";
import { jsonRequest } from "./client-request";

const root = (sessionId: string) => `/api/sessions/${encodeURIComponent(sessionId)}/source-control`;
const pr = (sessionId: string, number: number) => `${root(sessionId)}/pull-requests/${number}`;
const pendingOperations = new Map<string, string>();
async function collect<T>(load: (page: number) => Promise<SourceControlPage<T>>): Promise<SourceControlPage<T>> {
  const items: T[] = []; let page: number | undefined = 1;
  for (let count = 0; count < 10 && page; count++) { const result = await load(page); items.push(...result.items); page = result.nextPage; }
  return { items, ...(page ? { nextPage: page } : {}) };
}
async function write<T>(path: string, method: string, body: unknown): Promise<T> {
  const serialized = JSON.stringify(body);
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${method}:${path}:${serialized}`));
  const key = `agent-canvas.source-operation.${Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  let operationId = pendingOperations.get(key);
  try { operationId ??= localStorage.getItem(key) ?? undefined; } catch { /* In-memory deduplication remains available in private browser modes. */ }
  if (!operationId || !/^[a-f0-9-]{36}$/i.test(operationId)) operationId = crypto.randomUUID();
  pendingOperations.set(key, operationId);
  try { localStorage.setItem(key, operationId); } catch { /* Storage can be disabled by browser policy. */ }
  const result = await jsonRequest<T>(path, { method, headers: { "x-agent-canvas-operation-id": operationId }, body: serialized });
  pendingOperations.delete(key);
  try { localStorage.removeItem(key); } catch { /* No local storage was available. */ }
  return result;
}
export type RepositoryDetail = { protocolVersion: 1; repository: SourceControlRepository; name: string; url: string; defaultBranch: string; capabilities: SourceControlCapabilities };
export type LocalGitStatus = { headSha: string; branch: string | null; files: Array<{ path: string; index: string; worktree: string }> };
export type SourceMutation = { id: string; route: string; state: "pending" | "uncertain" | "succeeded" | "rejected"; updatedAt: string };
export const sourceControlClient = {
  operations: (sessionId: string) => jsonRequest<{ operations: SourceMutation[] }>(`${root(sessionId)}/operations`),
  reconcile: (sessionId: string, id: string) => write<{ operation: SourceMutation }>(`${root(sessionId)}/operations/${encodeURIComponent(id)}/reconcile`, "POST", {}),
  repository: (sessionId: string) => jsonRequest<RepositoryDetail>(`${root(sessionId)}/repository`),
  list: (sessionId: string, page = 1, query = "") => jsonRequest<SourceControlPage<SourceControlPullRequest>>(`${root(sessionId)}/pull-requests?page=${page}${query ? `&query=${encodeURIComponent(query)}` : ""}`),
  linked: (sessionId: string) => jsonRequest<{linkedPullRequests?:SourceControlPullRequest[]}>(`/api/sessions/${encodeURIComponent(sessionId)}/pull-requests`),
  stack: (sessionId:string,number:number) => jsonRequest<{stack:SourceControlStack|null}>(`${pr(sessionId,number)}/stack`),
  stackAction: (sessionId:string,number:number,input:SourceControlStackAction) => write<{status:string;stack:SourceControlStack|null}>(`${pr(sessionId,number)}/stack`,"POST",input),
  link: (sessionId: string, number: number, expectedHeadSha: string) => write<{linked:true}>(`${pr(sessionId,number)}/link`, "POST", {expectedHeadSha}),
  detail: (sessionId: string, number: number) => jsonRequest<SourceControlPullRequestDetail>(pr(sessionId, number)),
  diff: (sessionId: string, number: number, headSha: string) => jsonRequest<{ patch: string; truncated: boolean; headSha: string }>(`${pr(sessionId, number)}/diff?headSha=${encodeURIComponent(headSha)}`),
  checks: (sessionId: string, number: number) => collect((page) => jsonRequest<SourceControlPage<SourceControlCheck>>(`${pr(sessionId, number)}/checks?page=${page}`)),
  comments: (sessionId: string, number: number, page = 1) => jsonRequest<SourceControlPage<SourceControlComment>>(`${pr(sessionId, number)}/comments?page=${page}`),
  labels: (sessionId: string) => collect((page) => jsonRequest<SourceControlPage<SourceControlLabel>>(`${root(sessionId)}/labels?page=${page}`)),
  reviewers: (sessionId: string) => collect((page) => jsonRequest<SourceControlPage<SourceControlActor>>(`${root(sessionId)}/reviewers?page=${page}`)),
  review: (sessionId: string, number: number, input: SourceControlReviewInput) => write<{ submitted: true }>(`${pr(sessionId, number)}/review`, "POST", input),
  metadata: (sessionId: string, number: number, input: { title: string; body: string; expectedHeadSha: string }) => write<SourceControlPullRequestDetail>(pr(sessionId, number), "PATCH", input),
  action: (sessionId: string, number: number, action: SourceControlPullRequestAction, expectedHeadSha: string) => write<SourceControlPullRequestDetail>(`${pr(sessionId, number)}/action`, "POST", { action, expectedHeadSha }),
  merge: (sessionId: string, number: number, method: "merge" | "squash" | "rebase", expectedHeadSha: string) => write<SourceControlPullRequestDetail>(`${pr(sessionId, number)}/merge`, "POST", { method, expectedHeadSha }),
  setLabels: (sessionId: string, number: number, labels: string[], expectedHeadSha: string) => write<{ updated: true }>(`${pr(sessionId, number)}/labels`, "PUT", { labels, expectedHeadSha }),
  requestReviewers: (sessionId: string, number: number, reviewers: string[], expectedHeadSha: string, remove = false) => write<{ updated: true }>(`${pr(sessionId, number)}/reviewers`, "POST", { reviewers, expectedHeadSha, remove }),
  reply: (sessionId: string, number: number, parentId: string, body: string, expectedHeadSha: string) => write<{ submitted: true }>(`${pr(sessionId, number)}/reply`, "POST", { parentId, body, expectedHeadSha }),
  updateBranch: (sessionId: string, number: number, method:"merge"|"rebase", expectedHeadSha:string) => write<SourceControlPullRequestDetail>(`${pr(sessionId,number)}/update-branch`,"POST",{method,expectedHeadSha}),
  editComment: (sessionId:string,number:number,commentId:string,body:string,expectedHeadSha:string) => write<{updated:true}>(`${pr(sessionId,number)}/edit-comment`,"POST",{commentId,body,expectedHeadSha}),
  reactions: (sessionId:string,number:number,subjectId?:string) => jsonRequest<{items:SourceControlReaction[]}>(`${pr(sessionId,number)}/reactions${subjectId ? `?subjectId=${encodeURIComponent(subjectId)}` : ""}`),
  reaction: (sessionId: string, number: number, content: string, reacted: boolean, expectedHeadSha: string, subjectId?: string) => write<{ updated: true }>(`${pr(sessionId, number)}/reaction`, "POST", { content, reacted, expectedHeadSha, ...(subjectId ? {subjectId} : {}) }),
  resolveThread: (sessionId: string, number: number, threadId: string, resolved: boolean, expectedHeadSha: string) => write<{ updated: true }>(`${pr(sessionId, number)}/resolution`, "POST", { threadId, resolved, expectedHeadSha }),
  viewed: (sessionId: string, number: number, headSha: string) => jsonRequest<{ paths: string[] }>(`${pr(sessionId, number)}/viewed?headSha=${encodeURIComponent(headSha)}`),
  markViewed: (sessionId: string, number: number, path: string, viewed: boolean, expectedHeadSha: string) => write<{ paths: string[] }>(`${pr(sessionId, number)}/viewed`, "PUT", { path, viewed, expectedHeadSha }),
  clone: (sessionId:string,remoteUrl:string,destination:string) => write<{path:string;headSha:string}>(`${root(sessionId)}/clone`,"POST",{remoteUrl,destination}),
  create: (sessionId: string, input: { title: string; body: string; headRef: string; baseRef: string; expectedHeadSha: string; draft?: boolean }) => write<SourceControlPullRequestDetail>(`${root(sessionId)}/pull-requests`, "POST", input),
  gitStatus: (sessionId: string) => jsonRequest<LocalGitStatus>(`/api/sessions/${encodeURIComponent(sessionId)}/review/git/status`),
  stagedDiff: (sessionId: string) => jsonRequest<{ indexTree: string; headSha: string; patch: string; truncated: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}/review/git/staged-diff`),
  stage: (sessionId: string, paths: string[], expectedHeadSha: string, unstage = false) => jsonRequest<LocalGitStatus>(`/api/sessions/${encodeURIComponent(sessionId)}/review/git/${unstage ? "unstage" : "stage"}`, { method: "POST", body: JSON.stringify({ paths, expectedHeadSha }) }),
  commit: (sessionId: string, message: string, expectedHeadSha: string, expectedIndexTree: string) => jsonRequest<LocalGitStatus>(`/api/sessions/${encodeURIComponent(sessionId)}/review/git/commit`, { method: "POST", body: JSON.stringify({ message, expectedHeadSha, expectedIndexTree }) }),
  publish: (sessionId: string, branch: string, expectedHeadSha: string) => write<{ published: true; headSha: string; branch: string }>(`${root(sessionId)}/publish`, "POST", { remoteName: "origin", branch, expectedHeadSha }),
};

export function sourceDiffFiles(patch: string): Array<{ path: string; patch: string }> {
  return patch.split(/(?=^diff --git )/m).filter((part) => part.startsWith("diff --git ")).map((part) => ({
    path: /^\+\+\+ b\/(.+)$/m.exec(part)?.[1] ?? /^rename to (.+)$/m.exec(part)?.[1] ?? /^--- a\/(.+)$/m.exec(part)?.[1] ?? /^diff --git a\/.+ b\/(.+)$/m.exec(part)?.[1] ?? "Unknown file",
    patch: part,
  }));
}
