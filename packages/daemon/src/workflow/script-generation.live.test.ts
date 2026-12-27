import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  canonicalWorkflowJson,
  validateWorkflowJsonValue,
  type CanvasNodeRecord,
  type FilesystemContextRecord,
  type ProviderInstanceRecord,
  type ProviderSessionBinding,
  type RuntimeEvent,
  type SessionRecord,
  type StartSessionResponse,
  workflowExecutableDigest,
  type WorkflowExecutableDocumentV5,
  type WorkflowScriptReference,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { migrateWorkflowRecovery0058 } from "../db/workflow-recovery-migration";
import { createSessionLaunchManager } from "../sessions/launch-queue";
import { createClaudeSdkProvider } from "../sessions/provider-runtime/claude-sdk/claude-sdk-provider";
import { createWorkflowActions } from "./actions";
import { createWorkflowAgentRuntime, type WorkflowAgentRuntime } from "./agent-runtime";
import { createWorkflowAgentExecutionStore } from "./agent-runtime-store";
import { WORKFLOW_AGENT_CAPABILITIES, workflowCapabilityDigest } from "./execution-dependencies";
import { createWorkflowExecutionStore } from "./execution-store";
import { createWorkflowScheduler, type WorkflowScheduler } from "./scheduler";
import { createWorkflowStore } from "./store";

import { createContentStore } from "../external-data/content-store";
import { createWorkflowScriptRuntime } from "./script-runtime";
import { createWorkflowPrimitivesStore } from "./primitives-store";
import { createWorkflowPrimitiveScriptAccess } from "./primitive-script-access";
import { workflowPrimitivesRuntimeAdmission } from "./runtime-admission";
const liveTest = process.env.AGENT_CANVAS_LIVE_GENERATED_SCRIPT === "1" ? test : test.skip;
const temporaryDirectories: string[] = [];

afterEach(() => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

function databaseFile(): string {
  const directory = mkdtempSync(join(tmpdir(), "agent-canvas-execution-scheduler-live-"));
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
  throw new Error(`Live generic workflow execution did not settle within ${timeoutMs}ms.`);
}

function acceptanceDocument(reference: WorkflowScriptReference): WorkflowExecutableDocumentV5 {
  const port = (id: string, type: string) => ({ id, required: true, schema: { type } });
  const source = port("source", "string");
  const code = port("code", "object");
  const answer = port("answer", "number");
  const agent = {
    id: "author",
    title: "Generate a script",
    kind: "agent" as const,
    objective:
      "Do not use tools or modify files. Author a Bun TypeScript script. The script reads one JSON object from stdin with numeric value, logs 'generated script executed' to stdout, and writes JSON {answer: value + 1} to process.env.WORKFLOW_OUTPUT_PATH. Return the complete source code as outputs.source in your successful workflow result. Use Bun.stdin.json() and Bun.write(). Do not include markdown fences inside the source string.",
    dependsOn: [],
    dependencyJoin: { kind: "all" as const },
    inputPorts: [],
    outputPorts: [source],
    execution: {
      profileId: "default",
      context: { kind: "run_default" as const },
      capabilityReferences: [{ capabilityId: "workspace.execute", version: 1 }],
      skillReferences: [],
      mcpReferences: [],
      authority: { mode: "workspace_write" as const, allowedPaths: [] },
      limits: { timeoutMs: 80000 },
      resultContract: {
        acceptance: "accept_valid_report" as const,
        outputSchema: {
          type: "object",
          properties: { source: { type: "string" } },
          required: ["source"],
          additionalProperties: false,
        },
      },
    },
  };
  return {
    documentSchemaVersion: 5,
    title: "Live generated script acceptance",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [port("value", "number")],
    outputs: [answer],
    primitives: {
      state: [{ namespace: "generated", scope: "run", schema: { type: "object" } }],
      events: [],
      schedules: [],
      admission: { kind: "start_or_signal", maxPendingEvents: 100 },
    },
    policies: { failureMode: "fail_fast" },
    steps: [
      agent,
      {
        id: "publish",
        title: "Publish generated code",
        kind: "script",
        dependsOn: [{ stepId: "author", availability: { kind: "always" } }],
        dependencyJoin: { kind: "all" },
        inputPorts: [source],
        outputPorts: [code],
        script: { kind: "asset", reference },
        environment: { id: "bun", version: 1 },
        authority: { mode: "read_only" },
      },
      {
        id: "execute",
        title: "Execute generated code",
        kind: "script",
        dependsOn: [{ stepId: "publish", availability: { kind: "always" } }],
        dependencyJoin: { kind: "all" },
        inputPorts: [code, port("value", "number")],
        outputPorts: [answer],
        script: { kind: "input", inputId: "code" },
        environment: { id: "bun", version: 1 },
        authority: { mode: "read_only" },
      },
    ],
    dataBindings: [
      {
        id: "source",
        source: { kind: "step_output", stepId: "author", outputId: "source" },
        target: { kind: "step_input", stepId: "publish", inputId: "source" },
        availability: { kind: "always" },
      },
      {
        id: "code",
        source: { kind: "step_output", stepId: "publish", outputId: "code" },
        target: { kind: "step_input", stepId: "execute", inputId: "code" },
        availability: { kind: "always" },
      },
      {
        id: "value",
        source: { kind: "workflow_input", inputId: "value" },
        target: { kind: "step_input", stepId: "execute", inputId: "value" },
      },
      {
        id: "answer",
        source: { kind: "step_output", stepId: "execute", outputId: "answer" },
        target: { kind: "workflow_output", outputId: "answer" },
        availability: { kind: "always" },
      },
    ],
  };
}

liveTest(
  "a real Claude harness generates an immutable script consumed later in the same run",
  async () => {
    const startedAt = new Date().toISOString();
    const file = databaseFile();
    const db = new Database(file);
    initializeDaemonDatabase(db);
    migrateWorkflowRecovery0058(db);
    const now = () => new Date().toISOString();
    const definitions = createWorkflowStore({ db, now });
    const legacyActions = createWorkflowActions({
      store: definitions,
      assertLocalWritable: () => undefined,
      now,
    });
    const actor = { kind: "system" as const, id: "scheduler-live-acceptance" };
    const blobs = createContentStore({
      db,
      rootDir: join(dirname(file), "content"),
      locationId: "live",
      now,
    });
    const primitives = createWorkflowPrimitivesStore({ db, now });
    const scripts = createWorkflowScriptRuntime({
      db,
      blobs,
      dataDir: dirname(file),
      now,
      primitiveOperation: (execution, operation, request): Promise<unknown> =>
        scoped(execution, operation, request),
    });
    const scoped = createWorkflowPrimitiveScriptAccess({
      db,
      store: primitives,
      scripts,
      blobs,
      now,
    });
    scripts.publishEnvironment({
      id: "bun",
      version: 1,
      runtime: "bun",
      execution: { kind: "host", executable: process.execPath, version: Bun.version },
      dependencies: { kind: "none" },
      network: "deny",
      timeoutMs: 10000,
      maxOutputBytes: 65536,
    });
    const publisher = await scripts.publish(
      "publish-generated",
      `import {workflowPrimitive} from './workflow.mjs'; const input = await Bun.stdin.json(); const code = await workflowPrimitive('script.publish', {id:'generated-by-claude',source:input.source}); const context = await workflowPrimitive('context'); await workflowPrimitive('state.commit', {workflowId:context.workflowId,idempotencyKey:'generated',writes:[{address:{workflowId:context.workflowId,scope:'run',runId:context.runId,namespace:'generated',key:'code'},expectedRevision:0,value:code}],emit:[]}); await Bun.write(process.env.WORKFLOW_OUTPUT_PATH,JSON.stringify({code}));`,
    );
    const executable = acceptanceDocument(publisher);
    const version = {
      workflowId: "generated-script-live",
      version: 1,
      digest: workflowExecutableDigest(executable),
      sourceDraftRevision: 1,
      executableSnapshot: canonicalWorkflowJson(executable),
      executable,
    };
    primitives.install(version.workflowId, 1, executable.primitives, true);

    const runs = createWorkflowExecutionStore({ db, now, newId: () => crypto.randomUUID() });
    const executions = createWorkflowAgentExecutionStore({ db });
    const context: FilesystemContextRecord = {
      id: "context-scheduler-live",
      hostId: "host-scheduler-live",
      path: dirname(file),
      type: "repo_worktree",
      label: "workflow scheduler live worktree",
      createdAt: now(),
      lastUsedAt: now(),
    };
    const instance: ProviderInstanceRecord = {
      id: "claude-sdk-scheduler-live",
      hostId: context.hostId,
      kind: "claude-code",
      transport: "claude-sdk",
      label: "Claude SDK generic scheduler acceptance",
      config: {},
      enabled: true,
      createdAt: now(),
      updatedAt: now(),
    };
    const sessions = new Map<string, SessionRecord>();
    const events = new Map<string, RuntimeEvent[]>();
    const bindings = new Map<string, ProviderSessionBinding>();
    const asynchronousErrors: unknown[] = [];
    const runtimeRef: { current?: WorkflowAgentRuntime } = {};
    const provider = createClaudeSdkProvider({
      instance,
      lookupSession: (sessionId) => sessions.get(sessionId),

      updateAdapterSessionId: (sessionId, adapterSessionId) => {
        const current = sessions.get(sessionId);
        if (current) sessions.set(sessionId, { ...current, adapterSessionId, updatedAt: now() });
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
      localHostId: context.hostId,
      now,
      resolveAllocation: async ({ reservedSessionId }) => {
        const session = sessions.get(reservedSessionId);
        return session ? { verdict: "occupied", session } : { verdict: "available" };
      },
      createSession: async (request, options): Promise<StartSessionResponse> => {
        const session: SessionRecord = {
          id: options.reservedSessionId,
          hostId: context.hostId,
          contextId: context.id,
          runtimeAdapter: "claude-code",
          status: "starting",
          title: request.title ?? "Workflow scheduler live acceptance",
          prompt: request.prompt,
          launchOptions: request.launchOptions,
          createdAt: now(),
          updatedAt: now(),
        };
        sessions.set(session.id, session);
        bindings.set(session.id, provider.startSession({ session, context, request }));
        return { session, node: { id: `node-${session.id}` } as CanvasNodeRecord };
      },
      emitDelta: (delta) => {
        if (delta.kind === "session_launch") {
          void runtimeRef.current?.handleSessionLaunch(delta.operation).catch((error) => {
            asynchronousErrors.push(error);
          });
        }
      },
    });

    const schedulerRef: { current?: WorkflowScheduler } = {};
    runtimeRef.current = createWorkflowAgentRuntime({
      store: definitions,
      executions,
      actions: legacyActions,
      assertLocalWritable: () => undefined,
      assertLocalPathApproved: () => undefined,
      localHostId: context.hostId,
      getContext: () => context,
      getProviderInstance: () => instance,
      enqueueSessionLaunch: (key, request, expectation) =>
        launches.enqueuePinned(key, request, expectation),
      findSessionLaunch: (key) =>
        launches.list().find((operation) => operation.idempotencyKey === key),
      retrySessionLaunch: (launchId) => launches.retry(launchId),
      getSession: (sessionId) => sessions.get(sessionId),
      listRuntimeEvents: (sessionId) => events.get(sessionId) ?? [],
      reportOutcome: async (outcome) => {
        await schedulerRef.current!.reportAgentOutcome(outcome);
      },
      validateResult: (result, contract) => {
        const errors = contract.outputSchema
          ? validateWorkflowJsonValue(contract.outputSchema, result.outputs, "outputs").map(
              (issue) => issue.message,
            )
          : [];
        return errors.length ? { valid: false, errors } : { valid: true };
      },
      now,
    });
    const scheduler = createWorkflowScheduler({
      definitions,
      runs,
      outbox: definitions,
      actions: [],
      scriptRuntime: () => scripts,
      resolveAgentExecution: async ({ request, step }) => ({
        hostId: context.hostId,
        contextId: context.id,
        runtimeAdapter: "claude-code",
        providerInstanceId: instance.id,
        providerTransport: instance.transport,
        providerConfigDigest: createHash("sha256")
          .update(canonicalWorkflowJson(instance.config))
          .digest("hex"),
        runtimeMode: request.execution.runtimeMode,
        profileId: step.execution.profileId,
        capabilityReferences: step.execution.capabilityReferences,
        capabilities: step.execution.capabilityReferences.map((reference) => {
          const definition = WORKFLOW_AGENT_CAPABILITIES.find(
            (candidate) =>
              candidate.capabilityId === reference.capabilityId &&
              candidate.version === reference.version,
          );
          if (!definition) throw new Error("Live workflow capability is unavailable.");
          return { ...definition, digest: workflowCapabilityDigest(definition) };
        }),
        skillReferences: step.execution.skillReferences,
        mcpReferences: step.execution.mcpReferences,
        authority: step.execution.authority,
        limits: step.execution.limits,
      }),
      dispatchAgent: (request) => runtimeRef.current!.dispatchResolvedAgentEffect(request),
      findAgentExecution: (effectId) =>
        runtimeRef.current!.listExecutions().find((execution) => execution.effectId === effectId),
      cancelAgentExecution: (executionId, attemptFence) =>
        runtimeRef.current!.cancelExecution(executionId, attemptFence),
      now,
      newId: () => crypto.randomUUID(),
      ownerId: "scheduler-live",
    });
    schedulerRef.current = scheduler;

    try {
      const started = await scheduler.startSnapshot(
        {
          workflowId: version.workflowId,
          inputs: { value: 41 },
          execution: {
            contextId: context.id,
            providerInstanceId: instance.id,
            runtimeMode: "approval-required",
          },
        },
        actor,
        version,
        crypto.randomUUID(),
        {
          runtimeAdmission: workflowPrimitivesRuntimeAdmission(),
          triggerProvenance: { kind: "generated_script_acceptance" },
          transactionPrecondition: () => undefined,
          transactionPostcondition: () => undefined,
        },
      );
      const completed = await waitFor(() => {
        const run = runs.getRun(started.id)!;
        return ["succeeded", "failed", "cancelled", "waiting_human", "needs_attention"].includes(
          run.status,
        )
          ? run
          : undefined;
      });
      expect({
        status: completed.status,
        errors: asynchronousErrors,
        steps: completed.steps.map((step) => ({
          id: step.stepId,
          status: step.status,
          error: step.error,
        })),
      }).toMatchObject({ status: "succeeded", errors: [] });
      expect(completed.outputs).toEqual({ answer: 42 });
      expect(executions.list(completed.id)).toHaveLength(1);
      expect(launches.list()).toHaveLength(1);
      const generated = completed.steps.find((step) => step.stepId === "publish")!.outputs
        .code as WorkflowScriptReference;
      const source = (await scripts.readScript(generated)).toString();
      expect(source).toContain("WORKFLOW_OUTPUT_PATH");
      expect(
        primitives.readState({
          workflowId: version.workflowId,
          scope: "run",
          runId: completed.id,
          namespace: "generated",
          key: "code",
        })?.value,
      ).toEqual(generated);
      const execution = executions.list(completed.id)[0]!;
      expect(execution.sessionId).toBeTruthy();
      const receipt = scripts.inspect(
        completed.attempts.find((attempt) => attempt.stepId === "execute")!.effectId,
      ) as Record<string, unknown>;
      expect(receipt.script_digest).toBe(generated.digest);
      const evidence = {
        acceptance: "real-agent-generated-script",
        harness: "claude-sdk",
        gitCommit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
        startedAt,
        completedAt: now(),
        runId: completed.id,
        executionId: execution.id,
        sessionId: execution.sessionId,
        provider: instance,
        runtimeProfile: scripts.listEnvironments()[0],
        generatedScript: generated,
        source,
        receipt,
        outputs: completed.outputs,
      };
      if (process.env.AGENT_CANVAS_GENERATED_SCRIPT_EVIDENCE_PATH)
        writeFileSync(
          process.env.AGENT_CANVAS_GENERATED_SCRIPT_EVIDENCE_PATH,
          JSON.stringify(evidence, null, 2),
        );
      console.info(
        `[generated script live] harness=claude-sdk run=${completed.id} script=${generated.digest} output=42`,
      );
    } finally {
      for (const binding of bindings.values()) await provider.stopSession(binding);
      db.close();
    }
  },
  90_000,
);
