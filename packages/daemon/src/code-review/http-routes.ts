import { execFile } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";
import { promisify } from "node:util";
import { z } from "zod";
import type {
  SourceControlPullRequest,
  SourceControlRepository,
} from "../../../shared/src/source-control";
import { httpError, readBody, sendJson } from "../http";
import {
  SourceControlRepositoryActions,
  SourceControlViewStore,
} from "../source-control/repository-actions";
import { SourceControlError, SourceControlService } from "../source-control/service";
import { LocalReviewService, ReviewError } from "./service";
import { LocalGitActions } from "./git-actions";
import { SourceControlMutationJournal } from "../source-control/mutation-journal";

const exec = promisify(execFile);
const id = z.string().uuid();
const head = z.string().regex(/^[a-f0-9]{7,64}$/i);
const expected = { expectedHeadSha: head };
const shortText = z.string().min(1).max(1_000);
const line = z.object({
  path: z.string().min(1).max(4_096),
  side: z.enum(["old", "new"]),
  line: z.number().int().positive(),
});
const schemas = {
  diff: z
    .object({
      scope: z.enum(["working-tree", "branch", "turn"]),
      baseRef: shortText.optional(),
      beforeCheckpointId: id.optional(),
      afterCheckpointId: id.optional(),
    })
    .strict(),
  comment: line.extend({ snapshotId: id, body: z.string().trim().min(1).max(20_000) }).strict(),
  restore: z.object({ checkpointId: id, expectedWorktreeTree: head }).strict(),
  review: z
    .object({
      ...expected,
      body: z.string().max(65_000),
      verdict: z.enum(["approve", "request-changes"]).optional(),
      inline: line.optional(),
    })
    .strict(),
  metadata: z
    .object({ ...expected, title: shortText.optional(), body: z.string().max(65_000).optional() })
    .strict(),
  merge: z.object({ ...expected, method: z.enum(["merge", "squash", "rebase"]) }).strict(),
  action: z
    .object({
      ...expected,
      action: z.enum([
        "close",
        "reopen",
        "draft",
        "ready",
        "enable-auto-merge",
        "disable-auto-merge",
        "revert",
        "approve-workflows",
      ]),
    })
    .strict(),
  labels: z.object({ ...expected, labels: z.array(shortText).max(50) }).strict(),
  reviewers: z
    .object({
      ...expected,
      reviewers: z.array(shortText).min(1).max(20),
      remove: z.boolean().optional(),
    })
    .strict(),
  reply: z
    .object({ ...expected, parentId: shortText, body: z.string().trim().min(1).max(65_000) })
    .strict(),
  stack: z
    .object({
      ...expected,
      stackNumber: z.number().int().positive(),
      action: z.enum(["merge", "rebase"]),
      mergeMethod: z.enum(["merge", "squash", "rebase"]).optional(),
      expectedStackHeads: z
        .array(z.object({ number: z.number().int().positive(), headSha: head }).strict())
        .min(1)
        .max(100),
    })
    .strict(),
  updateBranch: z.object({ ...expected, method: z.enum(["merge", "rebase"]) }).strict(),
  editComment: z
    .object({ ...expected, commentId: shortText, body: z.string().trim().min(1).max(65000) })
    .strict(),
  reaction: z
    .object({
      ...expected,
      subjectId: shortText.optional(),
      content: z.enum(["+1", "-1", "laugh", "hooray", "confused", "heart", "rocket", "eyes"]),
      reacted: z.boolean(),
    })
    .strict(),
  resolution: z.object({ ...expected, threadId: shortText, resolved: z.boolean() }).strict(),
  viewed: z
    .object({ ...expected, path: z.string().min(1).max(4_096), viewed: z.boolean() })
    .strict(),
  create: z
    .object({
      ...expected,
      title: shortText,
      body: z.string().max(65_000),
      headRef: shortText,
      baseRef: shortText,
      draft: z.boolean().optional(),
    })
    .strict(),
  publish: z
    .object({
      ...expected,
      remoteName: z
        .string()
        .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/)
        .default("origin"),
      branch: shortText,
    })
    .strict(),
  clone: z.object({ remoteUrl: z.string().url().max(4_096), destination: shortText }).strict(),
  stage: z
    .object({
      expectedHeadSha: z.union([head, z.literal("unborn")]),
      paths: z.array(z.string().min(1).max(4_096)).min(1).max(500),
    })
    .strict(),
  commit: z
    .object({
      expectedHeadSha: z.union([head, z.literal("unborn")]),
      message: z.string().trim().min(1).max(65_000),
      expectedIndexTree: head.optional(),
    })
    .strict(),
  branch: z.object({ ...expected, branch: shortText }).strict(),
  worktree: z.object({ ...expected, branch: shortText, destination: shortText }).strict(),
};
async function body<T>(request: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readBody(request, 128 * 1024));
  } catch (error) {
    if ((error as { status?: number }).status) throw error;
    throw httpError(400, "Expected a JSON request body.");
  }
  const result = schema.safeParse(parsed);
  if (!result.success)
    throw httpError(
      400,
      result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "),
    );
  return result.data;
}

export interface CodeReviewRouteContext {
  repositoryPath: string;
  remoteUrl?: string;
  repository?: SourceControlRepository;
}
export interface CodeReviewRouteDependencies {
  review: LocalReviewService;
  sourceControl: SourceControlService;
  viewedFiles?: SourceControlViewStore;
  associatePullRequest?: (
    sessionId: string,
    pullRequest: SourceControlPullRequest,
  ) => Promise<void>;
  /** Resolve from trusted session placement, never a client-provided path. */
  resolveContext: (sessionId: string) => CodeReviewRouteContext | Promise<CodeReviewRouteContext>;
  /** Forward before consuming the body; returns true only when it sent the response. */
  handleRemote?: (
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    sessionId: string,
  ) => Promise<boolean>;
  /** Enforce canonical owner and placement epoch. */
  assertOwnership: (sessionId: string, mutation: boolean) => void | Promise<void>;
  /** Use the very same lock used by follow-ups, resume, stop, relocation, etc. */
  withLifecycleLock: <T>(sessionId: string, operation: () => Promise<T>) => Promise<T>;
  /** Stage/commit admission: hold idle conversation and workspace locks, recheck sole path ownership. */
  withIdleGitMutation?: <T>(sessionId: string, operation: () => Promise<T>) => Promise<T>;
  /** Must verify idle runtime, linked context, no other session using this path. */
  assertExclusive: (sessionId: string, repositoryPath: string) => void | Promise<void>;
  /** Optional trusted destination policy; clone is unavailable without it. */
  resolveCloneDestination?: (sessionId: string, destination: string) => string | Promise<string>;
}

export function createCodeReviewHttpHandler(deps: CodeReviewRouteDependencies) {
  const repositoryActions = new SourceControlRepositoryActions(deps.sourceControl);
  const gitActions = new LocalGitActions();
  const mutations = new SourceControlMutationJournal();
  return async (request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> => {
    const match = /^\/api\/sessions\/([^/]+)\/(review|source-control)(?:\/(.*))?$/.exec(
      url.pathname,
    );
    if (!match) return false;
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(match[1]!);
    } catch {
      throw httpError(400, "Invalid session identifier.");
    }
    const source = match[2] === "source-control",
      route = match[3] ?? "",
      method = request.method ?? "GET";
    if (await deps.handleRemote?.(request, response, url, sessionId)) return true;
    const mutation = method !== "GET" && !(method === "POST" && !source && route === "diff");
    const idleGitMutation =
      !source &&
      method === "POST" &&
      ["git/stage", "git/unstage", "git/commit"].includes(route) &&
      !!deps.withIdleGitMutation;
    await deps.assertOwnership(sessionId, mutation);
    try {
      const execute = async () => {
        await deps.assertOwnership(sessionId, mutation);
        const context = await deps.resolveContext(sessionId),
          repositoryPath = context.repositoryPath;
        let result: unknown;
        if (!source) {
          if (route === "diff" && method === "POST")
            result = {
              snapshot: await deps.review.diff({
                ...(await body(request, schemas.diff)),
                sessionId,
                repositoryPath,
              }),
            };
          else if (route === "checkpoints" && method === "GET")
            result = { checkpoints: await deps.review.listCheckpoints(repositoryPath, sessionId) };
          else if (route === "comments" && method === "GET") {
            const snapshotId = url.searchParams.get("snapshotId");
            result = {
              comments: (await deps.review.listComments(repositoryPath, sessionId)).filter(
                (comment) => !snapshotId || comment.snapshotId === snapshotId,
              ),
            };
          } else if (route === "comments" && method === "POST")
            result = {
              comment: await deps.review.addComment({
                ...(await body(request, schemas.comment)),
                sessionId,
                repositoryPath,
              }),
            };
          else if (route === "restore" && method === "POST")
            result = await deps.review.restoreCheckpoint({
              ...(await body(request, schemas.restore)),
              sessionId,
              repositoryPath,
              assertExclusive: () => deps.assertExclusive(sessionId, repositoryPath),
            });
          else if (route.startsWith("git/")) {
            const operation = route.slice(4),
              assertExclusive = () =>
                idleGitMutation ? undefined : deps.assertExclusive(sessionId, repositoryPath);
            if (operation === "status" && method === "GET")
              result = await gitActions.status(repositoryPath);
            else if (operation === "staged-diff" && method === "GET")
              result = await gitActions.stagedDiff(repositoryPath);
            else if (operation === "branches" && method === "GET")
              result = await gitActions.branches(repositoryPath);
            else if (operation === "worktrees" && method === "GET")
              result = await gitActions.worktrees(repositoryPath);
            else if ((operation === "stage" || operation === "unstage") && method === "POST")
              result = await gitActions.stage(repositoryPath, {
                ...(await body(request, schemas.stage)),
                unstage: operation === "unstage",
                assertExclusive,
              });
            else if (operation === "commit" && method === "POST")
              result = await gitActions.commit(repositoryPath, {
                ...(await body(request, schemas.commit)),
                assertExclusive,
              });
            else if ((operation === "branch" || operation === "checkout") && method === "POST")
              result = await gitActions.branch(repositoryPath, {
                ...(await body(request, schemas.branch)),
                checkout: operation === "checkout",
                assertExclusive,
              });
            else if (operation === "worktree" && method === "POST") {
              if (!deps.resolveCloneDestination)
                throw new ReviewError(
                  "unsupported",
                  "Worktree destination policy is not configured.",
                );
              const input = await body(request, schemas.worktree);
              result = await gitActions.addWorktree(repositoryPath, {
                ...input,
                destination: await deps.resolveCloneDestination(sessionId, input.destination),
                assertExclusive,
              });
            } else throw httpError(404, "Unknown local Git operation.");
          } else throw httpError(404, "Unknown code review operation.");
        } else {
          let reference = context.repository;
          if (!reference) {
            const remote =
              context.remoteUrl ??
              (
                await exec("git", ["remote", "get-url", "origin"], {
                  cwd: repositoryPath,
                  encoding: "utf8",
                  timeout: 10_000,
                })
              ).stdout.trim();
            reference = deps.sourceControl.resolveRemote(remote);
          }
          if (!reference)
            throw new SourceControlError(
              "unsupported",
              "The session's origin is not a configured source-control host.",
            );
          const pr = /^pull-requests\/([1-9]\d*)(?:\/(.*))?$/.exec(route);
          if (route === "operations" && method === "GET")
            result = { operations: await mutations.list(repositoryPath, sessionId) };
          else if (/^operations\/[a-f0-9-]{36}\/reconcile$/.test(route) && method === "POST") {
            const operationId = route.split("/")[1]!;
            result = {
              operation: await mutations.reconcile(
                repositoryPath,
                sessionId,
                operationId,
                async (record) => {
                  const input = record.input as Record<string, unknown>,
                    match = /^pull-requests\/([1-9]\d*)(?:\/(.*))?$/.exec(record.route);
                  if (!match) return undefined;
                  if (match[2] === "update-branch")
                    return deps.sourceControl.reconcileMutation(
                      reference!,
                      Number(match[1]),
                      match[2],
                      { ...input, expectedBaseSha: record.evidence?.branchUpdateBaseSha },
                    );
                  if (
                    match[2] === "merge" &&
                    reference!.kind === "gitlab" &&
                    input.method === "rebase"
                  )
                    return deps.sourceControl.reconcileMutation(
                      reference!,
                      Number(match[1]),
                      "merge",
                      {
                        ...input,
                        expectedHeadSha: record.evidence?.mergeRebaseHeadSha,
                        expectedBaseSha: record.evidence?.mergeRebaseBaseSha,
                      },
                    );
                  const current = await deps.sourceControl.getPullRequest(
                    reference!,
                    Number(match[1]),
                  );
                  if (current.pullRequest.headSha !== input.expectedHeadSha) return undefined;
                  if (match[2] === "merge" && current.pullRequest.state === "merged")
                    return current;
                  if (
                    !match[2] &&
                    record.method === "PATCH" &&
                    (input.title === undefined || current.pullRequest.title === input.title) &&
                    (input.body === undefined || current.pullRequest.body === input.body)
                  )
                    return current;
                  if (
                    match[2] === "action" &&
                    ((input.action === "close" && current.pullRequest.state === "closed") ||
                      (input.action === "reopen" && current.pullRequest.state === "open") ||
                      (input.action === "draft" && current.pullRequest.draft) ||
                      (input.action === "ready" && !current.pullRequest.draft))
                  )
                    return current;
                  return deps.sourceControl.reconcileMutation(
                    reference!,
                    Number(match[1]),
                    match[2] ?? "",
                    input,
                  );
                },
              ),
            };
          } else if (route === "repository" && method === "GET")
            result = await deps.sourceControl.getRepository(reference);
          else if (route === "labels" && method === "GET")
            result = await deps.sourceControl.listLabels(
              reference,
              Number(url.searchParams.get("page") ?? "1"),
            );
          else if (route === "reviewers" && method === "GET")
            result = await deps.sourceControl.listReviewerCandidates(
              reference,
              Number(url.searchParams.get("page") ?? "1"),
            );
          else if (route === "pull-requests" && method === "GET")
            result = await deps.sourceControl.listPullRequests(reference, {
              page: Number(url.searchParams.get("page") ?? "1"),
              headRef: url.searchParams.get("headRef") ?? undefined,
              query: url.searchParams.get("query") ?? undefined,
            });
          else if (route === "pull-requests" && method === "POST")
            result = await deps.sourceControl.createPullRequest(
              reference,
              await body(request, schemas.create),
            );
          else if (route === "publish" && method === "POST")
            result = await repositoryActions.publishBranch({
              ...(await body(request, schemas.publish)),
              repositoryPath,
            });
          else if (route === "clone" && method === "POST") {
            if (!deps.resolveCloneDestination)
              throw new SourceControlError(
                "unsupported",
                "Clone destination policy is not configured.",
              );
            const input = await body(request, schemas.clone);
            result = await repositoryActions.clone({
              ...input,
              destination: await deps.resolveCloneDestination(sessionId, input.destination),
            });
          } else if (pr) {
            const number = Number(pr[1]),
              operation = pr[2] ?? "";
            if (!Number.isSafeInteger(number)) throw httpError(400, "Invalid pull request number.");
            if (!operation && method === "GET")
              result = await deps.sourceControl.getPullRequest(reference, number);
            else if (operation === "link" && method === "POST") {
              if (!deps.associatePullRequest)
                throw httpError(422, "Session pull request association is unavailable.");
              const input = await body(request, z.object(expected).strict());
              const detail = await deps.sourceControl.getPullRequest(reference, number);
              if (detail.pullRequest.headSha !== input.expectedHeadSha)
                throw new SourceControlError("conflict", "Pull request changed since review.");
              await deps.associatePullRequest(sessionId, detail.pullRequest);
              result = { linked: true };
            } else if (!operation && method === "PATCH")
              result = await deps.sourceControl.editMetadata(
                reference,
                number,
                await body(request, schemas.metadata),
              );
            else if (operation === "diff" && method === "GET")
              result = await deps.sourceControl.getDiff(
                reference,
                number,
                url.searchParams.get("headSha") ?? undefined,
              );
            else if (operation === "checks" && method === "GET")
              result = await deps.sourceControl.getChecks(
                reference,
                number,
                Number(url.searchParams.get("page") ?? "1"),
              );
            else if (operation === "comments" && method === "GET")
              result = await deps.sourceControl.listComments(
                reference,
                number,
                Number(url.searchParams.get("page") ?? "1"),
              );
            else if (operation === "review" && method === "POST")
              result = await deps.sourceControl.submitReview(
                reference,
                number,
                await body(request, schemas.review),
              );
            else if (operation === "merge" && method === "POST")
              result = await deps.sourceControl.merge(
                reference,
                number,
                await body(request, schemas.merge),
              );
            else if (operation === "action" && method === "POST")
              result = await deps.sourceControl.act(
                reference,
                number,
                await body(request, schemas.action),
              );
            else if (operation === "labels" && method === "PUT")
              result = await deps.sourceControl.setLabels(
                reference,
                number,
                await body(request, schemas.labels),
              );
            else if (operation === "reviewers" && method === "GET")
              result = await deps.sourceControl.currentReviewers(reference, number);
            else if (operation === "reviewers" && method === "POST")
              result = await deps.sourceControl.requestReviewers(
                reference,
                number,
                await body(request, schemas.reviewers),
              );
            else if (operation === "reply" && method === "POST")
              result = await deps.sourceControl.reply(
                reference,
                number,
                await body(request, schemas.reply),
              );
            else if (operation === "stack" && method === "GET")
              result = await deps.sourceControl.getStack(reference, number);
            else if (operation === "stack" && method === "POST")
              result = await deps.sourceControl.actOnStack(
                reference,
                number,
                await body(request, schemas.stack),
              );
            else if (operation === "update-branch" && method === "POST")
              result = await deps.sourceControl.updateBranch(
                reference,
                number,
                await body(request, schemas.updateBranch),
              );
            else if (operation === "edit-comment" && method === "POST")
              result = await deps.sourceControl.editComment(
                reference,
                number,
                await body(request, schemas.editComment),
              );
            else if (operation === "reactions" && method === "GET")
              result = await deps.sourceControl.listReactions(
                reference,
                number,
                url.searchParams.get("subjectId") ?? undefined,
              );
            else if (operation === "reaction" && method === "POST")
              result = await deps.sourceControl.setReaction(
                reference,
                number,
                await body(request, schemas.reaction),
              );
            else if (operation === "resolution" && method === "POST")
              result = await deps.sourceControl.setThreadResolution(
                reference,
                number,
                await body(request, schemas.resolution),
              );
            else if (operation === "viewed" && reference.kind === "github") {
              if (method === "GET")
                result = await deps.sourceControl.viewedFiles(
                  reference,
                  number,
                  url.searchParams.get("headSha") ?? "",
                );
              else if (method === "PUT")
                result = await deps.sourceControl.setViewedFile(
                  reference,
                  number,
                  await body(request, schemas.viewed),
                );
              else throw httpError(405, "Method not supported.");
            } else if (operation === "viewed" && deps.viewedFiles) {
              if (method === "GET")
                result = {
                  paths: await deps.viewedFiles.list(
                    reference,
                    number,
                    url.searchParams.get("headSha") ?? "",
                  ),
                };
              else if (method === "PUT") {
                const input = await body(request, schemas.viewed);
                const current = await deps.sourceControl.getPullRequest(reference, number);
                if (current.pullRequest.headSha !== input.expectedHeadSha)
                  throw new SourceControlError("conflict", "Pull request changed since review.");
                result = {
                  paths: await deps.viewedFiles.set(
                    reference,
                    number,
                    input.expectedHeadSha,
                    input.path,
                    input.viewed,
                  ),
                };
              } else throw httpError(405, "Method not supported.");
            } else throw httpError(404, "Unknown pull request operation.");
          } else throw httpError(404, "Unknown source-control operation.");
        }
        return result;
      };
      const fencedExecute = async () => {
        if (!source || !mutation || route.startsWith("operations/")) return execute();
        await deps.assertOwnership(sessionId, true);
        const context = await deps.resolveContext(sessionId);
        const raw = await readBody(request, 128 * 1024);
        let parsed: unknown;
        try {
          parsed = raw ? JSON.parse(raw) : {};
        } catch {
          throw httpError(400, "Expected a JSON request body.");
        }
        const operationId = request.headers["x-agent-canvas-operation-id"];
        return mutations.run(
          {
            repositoryPath: context.repositoryPath,
            sessionId,
            route,
            method,
            body: parsed,
            ...(typeof operationId === "string" ? { operationId } : {}),
          },
          execute,
        );
      };
      const result = idleGitMutation
        ? await deps.withIdleGitMutation!(sessionId, fencedExecute)
        : mutation
          ? await deps.withLifecycleLock(sessionId, fencedExecute)
          : await execute();
      sendJson(response, result, 200);
    } catch (error) {
      if (error instanceof ReviewError || error instanceof SourceControlError) {
        const status =
          error.code === "invalid"
            ? 400
            : error.code === "conflict"
              ? 409
              : error.code === "not-found"
                ? 404
                : error.code === "unsupported"
                  ? 422
                  : error.code === "unauthenticated"
                    ? 401
                    : error.code === "forbidden"
                      ? 403
                      : error.code === "rate-limited"
                        ? 429
                        : 502;
        throw httpError(status, error.message);
      }
      throw error;
    }
    return true;
  };
}
