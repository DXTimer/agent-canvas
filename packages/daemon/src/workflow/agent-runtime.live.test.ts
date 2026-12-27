import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CanvasNodeRecord,
  FilesystemContextRecord,
  ProviderInstanceRecord,
  ProviderSessionBinding,
  RuntimeEvent,
  SessionRecord,
  StartSessionResponse,
  WorkflowEffectRecord,
  WorkflowSubject,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createSessionLaunchManager } from "../sessions/launch-queue";
import { createClaudeSdkProvider } from "../sessions/provider-runtime/claude-sdk/claude-sdk-provider";
import { createWorkflowActions } from "./actions";
import {
  createWorkflowAgentRuntime,
  type WorkflowAgentRuntime,
  type WorkflowAgentRuntimeOutcome,
} from "./agent-runtime";
import { createWorkflowAgentExecutionStore } from "./agent-runtime-store";
import { createWorkflowStore } from "./store";

const liveTest = process.env.AGENT_CANVAS_LIVE_WORKFLOW_AGENT_RUNTIME === "1" ? test : test.skip;
const temporaryDirectories: string[] = [];

afterEach(() => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

function databaseFile(): string {
  const directory = mkdtempSync(join(tmpdir(), "agent-canvas-agent-runtime-live-"));
  temporaryDirectories.push(directory);
  return join(directory, "daemon.sqlite");
}

async function waitFor<T>(read: () => T | undefined, timeoutMs = 80_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await Bun.sleep(100);
  }
  const value = read();
  if (value !== undefined) return value;
  throw new Error(`Live workflow agent runtime did not settle within ${timeoutMs}ms.`);
}

function driveToAgentEffect(
  actions: ReturnType<typeof createWorkflowActions>,
  headSha: string,
): WorkflowEffectRecord {
  const subject: WorkflowSubject = { kind: "pull_request", pullRequestId: "pr-runtime-live" };
  actions.startPrReadinessRun({
    subject,
    headSha,
    runId: "run-runtime-live",
    workstreamId: "workstream-runtime-live",
  });
  actions.deliverSignal("run-runtime-live", {
    type: "step.succeeded",
    source: "executor",
    sourceEventId: "runtime-live:sync",
    subject,
    stepId: "sync_pull_request",
    attempt: 1,
    headSha,
    observedAt: new Date().toISOString(),
  });
  actions.deliverSignal("run-runtime-live", {
    type: "pull_request.checks_completed",
    source: "github",
    sourceEventId: "runtime-live:checks",
    subject,
    headSha,
    outcome: "success",
    observedAt: new Date().toISOString(),
  });
  const effect = actions
    .listEffects("run-runtime-live", "pending")
    .effects.find((candidate) => candidate.effect.kind === "run_agent_step");
  if (!effect) throw new Error("The live workflow did not owe an agent effect.");
  return effect;
}

liveTest(
  "a real Claude SDK session crosses the durable workflow runtime boundary",
  async () => {
    const file = databaseFile();
    let db = new Database(file);
    initializeDaemonDatabase(db);
    const now = () => new Date().toISOString();
    const store = createWorkflowStore({ db, now });
    const actions = createWorkflowActions({
      store,
      assertLocalWritable: () => undefined,
      now,
    });
    actions.registerProcedures();
    const effect = driveToAgentEffect(actions, "a".repeat(40));
    const executions = createWorkflowAgentExecutionStore({ db });
    const context: FilesystemContextRecord = {
      id: "context-runtime-live",
      hostId: "host-runtime-live",
      path: process.cwd(),
      type: "repo_worktree",
      label: "workflow runtime live worktree",
      createdAt: now(),
      lastUsedAt: now(),
    };
    const instance: ProviderInstanceRecord = {
      id: "claude-sdk-runtime-live",
      hostId: "host-runtime-live",
      kind: "claude-code",
      transport: "claude-sdk",
      label: "Claude SDK workflow runtime acceptance",
      config: {},
      enabled: true,
      createdAt: now(),
      updatedAt: now(),
    };
    const sessions = new Map<string, SessionRecord>();
    const events = new Map<string, RuntimeEvent[]>();
    const bindings = new Map<string, ProviderSessionBinding>();
    const outcomes: WorkflowAgentRuntimeOutcome[] = [];
    const asynchronousErrors: unknown[] = [];
    const runtimeRef: { current?: WorkflowAgentRuntime } = {};
    const provider = createClaudeSdkProvider({
      instance,
      lookupSession: (sessionId) => sessions.get(sessionId),

      updateAdapterSessionId: (sessionId, adapterSessionId) => {
        const current = sessions.get(sessionId);
        if (current) {
          sessions.set(sessionId, { ...current, adapterSessionId, updatedAt: now() });
        }
      },
      now,
    });
    provider.onEvent((event) => {
      events.set(event.sessionId, [...(events.get(event.sessionId) ?? []), event]);
      void runtimeRef.current?.observeRuntimeEvent(event).catch((error) => {
        asynchronousErrors.push(error);
      });
    });

    const launches = createSessionLaunchManager({
      db,
      localHostId: "host-runtime-live",
      now,
      resolveAllocation: async ({ reservedSessionId }) => {
        const session = sessions.get(reservedSessionId);
        return session ? { verdict: "occupied", session } : { verdict: "available" };
      },
      createSession: async (request, options): Promise<StartSessionResponse> => {
        const session: SessionRecord = {
          id: options.reservedSessionId,
          hostId: "host-runtime-live",
          contextId: context.id,
          runtimeAdapter: "claude-code",
          status: "starting",
          title: request.title ?? "Workflow runtime live acceptance",
          prompt: request.prompt,
          launchOptions: request.launchOptions,
          createdAt: now(),
          updatedAt: now(),
        };
        sessions.set(session.id, session);
        bindings.set(session.id, provider.startSession({ session, context, request }));
        return {
          session,
          node: { id: `node-${session.id}` } as CanvasNodeRecord,
        };
      },
      emitDelta: (delta) => {
        if (delta.kind === "session_launch") {
          void runtimeRef.current?.handleSessionLaunch(delta.operation).catch((error) => {
            asynchronousErrors.push(error);
          });
        }
      },
    });

    runtimeRef.current = createWorkflowAgentRuntime({
      store,
      executions,
      actions,
      assertLocalWritable: () => undefined,
      assertLocalPathApproved: () => undefined,
      localHostId: "host-runtime-live",
      getContext: () => context,
      getProviderInstance: () => instance,
      enqueueSessionLaunch: (key, request, expectation) =>
        launches.enqueuePinned(key, request, expectation),
      findSessionLaunch: (key) =>
        launches.list().find((operation) => operation.idempotencyKey === key),
      retrySessionLaunch: (launchId) => launches.retry(launchId),
      getSession: (sessionId) => sessions.get(sessionId),
      listRuntimeEvents: (sessionId) => events.get(sessionId) ?? [],
      reportOutcome: (outcome) => {
        outcomes.push(outcome);
      },
      now,
    });

    let linkedSessionId: string | undefined;
    try {
      const dispatched = await runtimeRef.current.dispatchResolvedAgentEffect({
        effect,
        stepId: "preview_smoke",
        attempt: 1,
        objective:
          "Do not use tools or modify files. Return a successful workflow result whose summary is exactly 'Claude runtime accepted'.",
        inputs: {},
        execution: {
          hostId: "host-runtime-live",
          contextId: context.id,
          runtimeAdapter: "claude-code",
          providerInstanceId: instance.id,
          providerTransport: instance.transport,
          providerConfigDigest: "empty-config",
          runtimeMode: "auto",
          profileId: instance.id,
          capabilityReferences: [],
          skillReferences: [],
          mcpReferences: [],
          authority: { mode: "workspace_write" },
          limits: {},
        },
        resultContract: { acceptance: "accept_valid_report" },
      });
      const completed = await waitFor(() => {
        const execution = executions.get(dispatched.id);
        return execution?.state === "succeeded" ? execution : undefined;
      });
      linkedSessionId = completed.sessionId;
      expect(linkedSessionId).toBeTruthy();
      expect(completed.attemptFence).toBe(dispatched.attemptFence);
      expect(completed.result).toMatchObject({
        version: 1,
        status: "succeeded",
        summary: "Claude runtime accepted",
      });
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]?.attemptFence).toBe(dispatched.attemptFence);
      expect(
        (events.get(linkedSessionId!) ?? []).some(
          (event) => event.type === "turn_finished" && event.providerKind === "claude-code",
        ),
      ).toBe(true);
      expect(asynchronousErrors).toEqual([]);

      for (const binding of bindings.values()) await provider.stopSession(binding);
      bindings.clear();
      db.close();
      db = new Database(file);
      initializeDaemonDatabase(db);
      const reopened = createWorkflowAgentExecutionStore({ db }).get(dispatched.id);
      expect(reopened).toMatchObject({
        attemptFence: dispatched.attemptFence,
        state: "succeeded",
        sessionId: linkedSessionId,
      });
      console.info(
        `[workflow agent runtime live] harness=claude-sdk execution=${dispatched.id} session=${linkedSessionId} fence=${dispatched.attemptFence} persisted=true`,
      );
    } finally {
      for (const binding of bindings.values()) await provider.stopSession(binding);
      db.close();
    }
  },
  90_000,
);
