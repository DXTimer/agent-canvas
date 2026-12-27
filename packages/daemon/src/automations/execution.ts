import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import type {
  AutomationRun,
  AutomationTarget,
  FilesystemContextRecord,
  ProviderInstanceRecord,
  ProviderSessionBinding,
  SessionRecord,
  RuntimeEvent,
} from "@agent-canvas/shared";
import type { SchemaDatabase } from "../db/migrations";
import type { createConversationService } from "../sessions/conversation-service";
import type { createSessionLaunchManager } from "../sessions/launch-queue";
import type { createWorkspaceCleanupManager } from "../contexts/cleanup-queue";
import type { AutomationStore } from "./store";
import type { AutomationExecution } from "./service";
import { httpError } from "../http";

const exec = promisify(execFile);
async function git(cwd: string, ...args: string[]) {
  return (
    await exec("git", args, { cwd, encoding: "utf8", timeout: 10_000, maxBuffer: 1_048_576 })
  ).stdout.trim();
}
function fingerprint(instance: ProviderInstanceRecord) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        kind: instance.kind,
        transport: instance.transport,
        config: instance.config,
      }),
    )
    .digest("hex");
}
export function createAutomationExecution(options: {
  db: SchemaDatabase;
  store: AutomationStore;
  hostId: string;
  contexts: () => FilesystemContextRecord[];
  instances: () => ProviderInstanceRecord[];
  session: (id: string) => SessionRecord;
  binding: (id: string) => ProviderSessionBinding | undefined;
  conversation: ReturnType<typeof createConversationService>;
  launches: ReturnType<typeof createSessionLaunchManager>;
  cleanup: ReturnType<typeof createWorkspaceCleanupManager>;
  assertWritable: (action: string) => void;
  assertPathApproved: (path: string, action: string) => void;
  resume: (id: string) => Promise<unknown>;
  stop: (id: string) => Promise<unknown>;
}) {
  const { db, store } = options;
  function workspace(target: AutomationTarget) {
    const id =
      target.kind === "job" ? target.contextId : options.session(target.sessionId).contextId;
    const context = options.contexts().find((c) => c.id === id && c.hostId === options.hostId);
    if (!context || !existsSync(context.path))
      throw httpError(409, "Automation workspace is missing on its owning host.");
    options.assertPathApproved(context.path, "Automation workspace");
    return context;
  }
  async function validateTarget(target: AutomationTarget): Promise<AutomationTarget> {
    options.assertWritable("Automation authoring");
    const context = workspace(target);
    if (target.kind === "heartbeat") {
      const session = options.session(target.sessionId);
      const binding = options.binding(session.id);
      const instance = options
        .instances()
        .find(
          (i) => i.id === binding?.providerInstanceId && i.enabled && i.hostId === options.hostId,
        );
      if (
        session.hostId !== options.hostId ||
        !binding?.adapterSessionId ||
        !instance ||
        !["claude-sdk", "codex-app-server"].includes(instance.transport)
      )
        throw httpError(
          409,
          "Heartbeat needs an existing native Claude SDK or Codex app-server conversation on this host.",
        );
      if (target.nativeSessionId && target.nativeSessionId !== binding.adapterSessionId)
        throw httpError(
          409,
          "Heartbeat native conversation identity changed. Review the conversation binding.",
        );
      return { ...target, nativeSessionId: binding.adapterSessionId };
    }
    const instance = options
      .instances()
      .find((i) => i.id === target.providerInstanceId && i.enabled && i.hostId === options.hostId);
    if (
      !instance ||
      instance.kind !== target.runtimeAdapter ||
      !["claude-sdk", "codex-app-server"].includes(instance.transport)
    )
      throw httpError(
        409,
        "Choose an enabled Claude SDK or Codex app-server provider on the owning host.",
      );
    if (target.workspace === "worktree") {
      if (!context.repo?.root) throw httpError(400, "New worktrees require a Git repository.");
      let baseRef = target.baseRef;
      if (!baseRef) {
        for (const candidate of [
          "refs/remotes/origin/HEAD",
          "refs/heads/main",
          "refs/heads/master",
        ]) {
          try {
            await git(context.repo.root, "rev-parse", "--verify", `${candidate}^{commit}`);
            baseRef = candidate;
            break;
          } catch {
            /* Try the next default-branch reference. */
          }
        }
        baseRef ??= await git(context.repo.root, "symbolic-ref", "HEAD");
      }
      await git(
        context.repo.root,
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${baseRef}^{commit}`,
      );
      return {
        ...target,
        baseRef,
        cleanup: target.cleanup ?? "unchanged",
        providerFingerprint: fingerprint(instance),
      };
    }
    return { ...target, providerFingerprint: fingerprint(instance) };
  }
  function events(sessionId: string) {
    return (
      db
        .prepare(
          `SELECT event_json FROM conversation_items WHERE session_id = ? AND
      (json_extract(event_json, '$.type') IN ('turn_started', 'turn_finished')) ORDER BY first_sequence`,
        )
        .all(sessionId) as { event_json: string }[]
    )
      .map((row) => JSON.parse(row.event_json) as RuntimeEvent)
      .filter((event) => !event.parentThreadId);
  }
  async function launch(run: AutomationRun) {
    const target = run.definition.target;
    if (target.kind !== "job") throw httpError(400, "Expected a fresh job.");
    const validated = await validateTarget(target);
    if (validated.kind !== "job" || validated.providerFingerprint !== target.providerFingerprint)
      throw httpError(
        409,
        "Provider settings changed after this occurrence was reserved. Edit the automation before another run.",
      );
    if (store.run(run.id).state !== "dispatching")
      throw httpError(409, "Automation dispatch was cancelled.");
    const operation = options.launches.enqueue(`automation:${run.id}`, {
      hostId: options.hostId,
      contextId: target.contextId,
      projectId: target.projectId,
      runtimeAdapter: target.runtimeAdapter,
      providerInstanceId: target.providerInstanceId,
      title: run.definition.name,
      prompt: executionPrompt(run),
      ...(target.inputOptions
        ? {
            initialInput: {
              ...target.inputOptions,
              model: target.launchOptions?.model,
              text: executionPrompt(run),
            },
          }
        : {}),
      launchOptions: target.launchOptions,
      ...(target.workspace === "worktree"
        ? { worktree: { create: true, baseRef: target.baseRef } }
        : {}),
    });
    store.saveRun({
      ...store.run(run.id),
      launchId: operation.id,
      sessionId: operation.reservedSessionId,
      updatedAt: new Date().toISOString(),
    });
    return operation;
  }
  const execution: AutomationExecution = {
    validateTarget,
    workspace: async (target) => workspace(target).path,
    launch,
    getLaunch: options.launches.get,
    cancelLaunch: async (id) => options.launches.cancel(id),
    async heartbeatReady(target) {
      await validateTarget(target);
      const state = await options.conversation.state(target.sessionId);
      if (
        state.activeTurnId ||
        state.interactionsPending ||
        state.recovery ||
        state.operations.some((o) => o.state !== "confirmed") ||
        state.submissions.some((s) =>
          ["queued", "dispatching", "delivery_unknown"].includes(s.state),
        )
      )
        return false;
      // Persisted lifecycle status does not prove a native connection survived
      // a daemon restart. Native resume is idempotent for these two providers.
      await options.resume(target.sessionId);
      const binding = options.binding(target.sessionId);
      if (binding?.adapterSessionId !== target.nativeSessionId)
        throw httpError(409, "Resume did not preserve the heartbeat conversation identity.");
      return true;
    },
    async submit(run) {
      const target = await validateTarget(run.definition.target);
      if (target.kind !== "heartbeat") throw httpError(400, "Expected a heartbeat.");
      const session = options.session(target.sessionId);
      const binding = options.binding(session.id)!;
      const assertAdmission = () => {
        if (!["dispatching", "running"].includes(store.run(run.id).state))
          throw httpError(409, "Automation dispatch was cancelled.");
      };
      assertAdmission();
      store.saveRun({
        ...store.run(run.id),
        contextId: session.contextId,
        execution: {
          contextId: session.contextId,
          providerInstanceId: binding.providerInstanceId,
          runtimeAdapter: session.runtimeAdapter as "claude-code" | "codex-cli",
          nativeSessionId: binding.adapterSessionId,
          launchOptions: session.launchOptions,
        },
        updatedAt: new Date().toISOString(),
      });
      await options.conversation.submit(
        run.sessionId!,
        run.submissionId!,
        { text: executionPrompt(run) },
        "queue",
        assertAdmission,
      );
    },
    async cancelSubmission(run) {
      if (!run.sessionId || !run.submissionId) return;
      try {
        await options.conversation.cancel(run.sessionId, run.submissionId);
      } catch (error) {
        if ((error as { status?: number }).status === 404) return;
        throw error;
      }
    },
    async reconcile(run) {
      if (run.state === "dispatching" && run.definition.target.kind === "job" && !run.launchId) {
        const operation = await launch(run);
        return { launchId: operation.id, sessionId: operation.reservedSessionId };
      }
      if (!run.sessionId) return;
      let providerTurnId = run.providerTurnId;
      if (run.submissionId) {
        let submission;
        try {
          submission = options.conversation.submission(run.sessionId, run.submissionId).submission;
        } catch (error) {
          if ((error as { status?: number }).status !== 404) throw error;
          await execution.submit(run);
          return { state: "running" };
        }
        if (submission.state === "delivery_unknown")
          return {
            state: "needs_attention",
            reason: "Heartbeat delivery is uncertain. Review its queued message before resuming.",
          };
        if (submission.state === "failed" || submission.state === "cancelled")
          return { state: submission.state, reason: submission.error };
        providerTurnId ??= submission.providerTurnId;
      }
      const nativeEvents = events(run.sessionId);
      providerTurnId ??= nativeEvents.find(
        (event) =>
          event.type === "turn_started" &&
          (!run.submissionId || event.submissionId === run.submissionId),
      )?.turnId;
      const completed = providerTurnId
        ? nativeEvents.find(
            (event) => event.type === "turn_finished" && event.turnId === providerTurnId,
          )
        : undefined;
      // Claude's first turn can start before SDK initialization supplies its
      // native ID. Persist the confirmed binding once it becomes available.
      const nativeSessionId =
        completed?.threadId ?? options.binding(run.sessionId)?.adapterSessionId;
      const metadata =
        nativeSessionId && run.execution
          ? { execution: { ...run.execution, nativeSessionId } }
          : {};
      if (completed?.type === "turn_finished") {
        const failed =
          /error|fail|cancel|interrupt|stop/iu.test(completed.stopReason) &&
          !/end_turn|stop_sequence/iu.test(completed.stopReason);
        return {
          ...metadata,
          providerTurnId,
          state: failed ? "failed" : "completed",
          reason: failed ? completed.stopReason : undefined,
        };
      }
      const state = await options.conversation.state(run.sessionId);
      if (state.recovery?.state === "unknown")
        return { ...metadata, state: "needs_attention", reason: state.recovery.message };
      const session = options.session(run.sessionId);
      if (session.status === "failed" || session.status === "stopped")
        return {
          ...metadata,
          state: "failed",
          reason: "Conversation stopped before a confirmed turn result.",
        };
      return providerTurnId || nativeSessionId ? { ...metadata, providerTurnId } : undefined;
    },
    async cleanup(run) {
      const target = run.definition.target;
      if (target.kind !== "job" || target.workspace !== "worktree") return;
      if (target.cleanup === "retain")
        return { state: "retained", reason: "Workspace retained by configuration." };
      const session = options.session(run.sessionId!);
      const context = options.contexts().find((c) => c.id === session.contextId);
      if (!context || !run.startingCommit || !run.providerTurnId)
        return {
          state: "retained",
          reason: "Starting commit or completed native turn could not be verified.",
        };
      if (
        store
          .list()
          .some(
            (a) =>
              a.status !== "completed" &&
              a.target.kind === "heartbeat" &&
              a.target.sessionId === session.id,
          )
      )
        return { state: "retained", reason: "Conversation has a heartbeat." };
      const turns = events(session.id).filter((e) => e.type === "turn_started");
      if (turns.length !== 1 || turns[0]?.turnId !== run.providerTurnId)
        return { state: "retained", reason: "Conversation continued after the automation turn." };
      return options.conversation.withIdleSession(session.id, async () => {
        if (
          (await git(context.path, "rev-parse", "HEAD")) !== run.startingCommit ||
          (await git(context.path, "status", "--porcelain"))
        )
          return { state: "retained" as const, reason: "Worktree has changed or committed work." };
        await options.stop(session.id);
        const operation = await options.cleanup.enqueue(`automation:${run.id}`, context.id, {
          ownerSessionId: session.id,
          cleanupIntent: "done",
        });
        return { state: "queued" as const, operationId: operation.id };
      });
    },
    reconcileCleanup(run) {
      if (!run.cleanup?.operationId) return run.cleanup;
      const operation = options.cleanup.get(run.cleanup.operationId);
      if (operation.phase === "cleaned") return { ...run.cleanup, state: "cleaned" };
      if (operation.phase === "failed" || operation.phase === "canceled")
        return { ...run.cleanup, state: "retained", reason: operation.error ?? operation.message };
      return run.cleanup;
    },
  };
  return {
    ...execution,
    async beforeStart(session: SessionRecord) {
      const run = store
        .runs(undefined, true, 10_000)
        .find((run) => run.sessionId === session.id && run.definition.target.kind === "job");
      if (!run) return;
      const context = options.contexts().find((c) => c.id === session.contextId);
      if (context && run.definition.target.kind === "job")
        store.saveRun({
          ...run,
          contextId: context.id,
          execution: {
            contextId: context.id,
            providerInstanceId: run.definition.target.providerInstanceId,
            runtimeAdapter: run.definition.target.runtimeAdapter,
            launchOptions: session.launchOptions,
            inputOptions: run.definition.target.inputOptions,
          },
          startingCommit: context.repo?.root
            ? await git(context.path, "rev-parse", "HEAD").catch(() => undefined)
            : undefined,
          updatedAt: new Date().toISOString(),
        });
    },
  };
}

function executionPrompt(run: AutomationRun) {
  return `${run.definition.prompt}\n\nAutomation run: ${run.id}. After doing the work, use automation_report to report no_change, result, or needs_attention. Set complete only when this automation has achieved its objective and needs no future runs.`;
}
