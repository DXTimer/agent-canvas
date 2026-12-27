import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  canonicalWorkflowJson,
  workflowExecutableDigest,
  type WorkflowExecutableDocument,
} from "@agent-canvas/shared";
import type { AddressInfo } from "node:net";
import { createDaemonHttpServer } from "../http-server";
import { initializeDaemonDatabase } from "../db/schema";
import { migrateWorkflowRecovery0058 } from "../db/workflow-recovery-migration";
import { createWorkflowActions } from "./actions";
import { createWorkflowExecutionActions } from "./execution-actions";
import { createWorkflowExecutionStore } from "./execution-store";
import { createWorkflowExecutionProfileStore } from "./execution-profile-store";
import { createWorkflowInvocationExecutionController } from "./invocation-execution-controller";
import { createWorkflowInvocationOrchestrator } from "./invocation-orchestrator";
import { createWorkflowInvocationRootLauncher } from "./invocation-root-launcher";
import { createWorkflowInvocationStore } from "./invocation-store";
import { createWorkflowScheduler } from "./scheduler";
import { createWorkflowStore } from "./store";

const T0 = "2026-09-09T03:00:00.000Z";
const ORIGIN = "http://localhost:5173";
const openServers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (openServers.length) await openServers.pop()?.();
});

async function harness() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  migrateWorkflowRecovery0058(db);
  const definitions = createWorkflowStore({ db, now: () => T0 });
  definitions.createWorkflowDraft({
    workflowId: "decision-workflow",
    actor: { kind: "human", id: "creator" },
    executable: {
      documentSchemaVersion: 1,
      title: "Decision workflow",
      triggers: [{ id: "manual", kind: "manual" }],
      inputs: [],
      outputs: [],
      steps: [
        {
          id: "decision",
          title: "Approve",
          kind: "decision",
          dependsOn: [],
          dependencyJoin: "all",
          inputPorts: [],
          outputPorts: [],
          question: "Continue?",
          inputSchema: {
            type: "object",
            properties: { note: { type: "string" } },
            required: ["note"],
            additionalProperties: false,
          },
          outcomes: [
            { id: "approve", label: "Approve", response: "approve", runOutcome: "continue" },
            { id: "deny", label: "Deny", response: "deny", runOutcome: "fail" },
            { id: "cancel", label: "Cancel", response: "cancel", runOutcome: "cancel" },
          ],
        },
      ],
      dataBindings: [],
      policies: { failureMode: "fail_fast" },
    },
  });
  const decisionVersion = definitions.activateWorkflowDraft({
    workflowId: "decision-workflow",
    expectedRevision: 0,
    expectedLayoutRevision: 0,
    actor: { kind: "human", id: "creator" },
    preflightIssues: [],
  });
  if (!decisionVersion.version) throw new Error("Decision fixture did not activate.");
  const invocationExecutable: WorkflowExecutableDocument = {
    documentSchemaVersion: 3,
    title: "Invocation workflow",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [],
    steps: [
      {
        id: "invoke-decision",
        title: "Invoke decision",
        kind: "invoke",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [],
        target: {
          workflowId: decisionVersion.version.workflowId,
          version: decisionVersion.version.version,
          digest: decisionVersion.version.digest,
        },
        execution: { kind: "inherit_root" },
        inputBindings: [],
        outputBindings: [],
      },
    ],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
  };
  db.prepare(
    `INSERT INTO workflow_records
     (id, title, active_version, created_by_json, created_at, updated_at)
     VALUES (?, ?, 1, ?, ?, ?)`,
  ).run(
    "invoke-workflow",
    invocationExecutable.title,
    canonicalWorkflowJson({ kind: "human", id: "creator" }),
    T0,
    T0,
  );
  db.prepare(
    `INSERT INTO workflow_versions
     (workflow_id, version, schema_version, digest, source_draft_revision,
      executable_json, activated_by_json, activated_at)
     VALUES (?, 1, 3, ?, 0, ?, ?, ?)`,
  ).run(
    "invoke-workflow",
    workflowExecutableDigest(invocationExecutable),
    canonicalWorkflowJson(invocationExecutable),
    canonicalWorkflowJson({ kind: "human", id: "creator" }),
    T0,
  );
  let ids = 0;
  const executionStore = createWorkflowExecutionStore({
    db,
    now: () => T0,
    newId: () => `id-${++ids}`,
  });
  const scheduler = createWorkflowScheduler({
    definitions,
    runs: executionStore,
    outbox: definitions,
    actions: [],
    resolveAgentExecution: async () => {
      throw new Error("No agent steps in fixture.");
    },
    dispatchAgent: async () => {
      throw new Error("No agent steps in fixture.");
    },
    now: () => T0,
    newId: () => `id-${++ids}`,
    ownerId: "http-test",
  });
  const invocationStore = createWorkflowInvocationStore({
    db,
    now: () => T0,
    newFence: () => `fence-${++ids}`,
  });
  const invocationOrchestrator = createWorkflowInvocationOrchestrator({
    invocations: invocationStore,
    runs: executionStore,
    scheduler,
    now: () => T0,
    ownerId: "http-invocation-test",
  });
  const invocationLauncher = createWorkflowInvocationRootLauncher({
    definitions,
    scheduler,
    orchestrator: invocationOrchestrator,
    newId: () => `root-${++ids}`,
  });
  const invocationController = createWorkflowInvocationExecutionController({
    definitions,
    runs: executionStore,
    invocations: invocationStore,
    launcher: invocationLauncher,
    orchestrator: invocationOrchestrator,
  });
  const workflowExecutionActions = createWorkflowExecutionActions({
    store: executionStore,
    scheduler,
    agentExecutions: { list: () => [] },
    profiles: createWorkflowExecutionProfileStore({ db, now: () => T0 }),
    getProviderInstance: (id) =>
      id === "codex-app-server"
        ? {
            id,
            hostId: "local",
            kind: "codex-cli",
            transport: "codex-app-server",
            label: "Codex app server",
            config: {},
            enabled: true,
            createdAt: T0,
            updatedAt: T0,
          }
        : undefined,
    assertLocalWritable: () => undefined,
    invocations: invocationController,
  });
  const workflowActions = createWorkflowActions({
    store: definitions,
    assertLocalWritable: () => undefined,
    now: () => T0,
  });
  workflowActions.registerProcedures();
  const unrelated = {
    backupActions: {},
    systemActions: {},
    hostActions: {},
    sessionActions: {},
    projectActions: {},
    secretsActions: {},
    attentionActions: {},
    speechActions: {},
    canvasActions: {},
    eventsActions: {},
    previewActions: {},
    libraryActions: {},
    usageActions: {},
    integrations: {},
    integrationMcp: {},
    integrationSetupMcp: {},
    contextWorkActions: {},
    externalData: { allowedOrigins: [ORIGIN] },
    humanControl: { allowedOrigins: [ORIGIN] },
    credentialBackends: { allowedOrigins: [ORIGIN] },
  };
  const server = createDaemonHttpServer({
    bindHost: "127.0.0.1",
    port: 0,
    getTrustRecord: () => undefined,
    workflowActions,
    workflowExecutionActions,
    ...unrelated,
  } as unknown as Parameters<typeof createDaemonHttpServer>[0]);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  };
  openServers.push(close);
  return { base };
}

function request(init: RequestInit = {}) {
  return {
    ...init,
    headers: {
      origin: ORIGIN,
      "content-type": "application/json",
      "x-agent-canvas-actor-id": "operator-1",
      ...(init.headers ?? {}),
    },
  };
}

describe("standalone workflow execution HTTP boundary", () => {
  test("creates and lists immutable execution profiles from an enabled provider", async () => {
    const { base } = await harness();
    const createdResponse = await fetch(
      `${base}/api/workflow-execution-profiles`,
      request({
        method: "POST",
        body: JSON.stringify({
          id: "codex-readonly",
          version: 1,
          title: "Codex read-only",
          providerInstanceId: "codex-app-server",
          runtimeAdapter: "codex-cli",
          runtimeMode: "approval-required",
          model: "gpt-6-astra",
        }),
      }),
    );
    expect(createdResponse.status).toBe(201);
    const created = (await createdResponse.json()) as { profile: Record<string, unknown> };
    expect(created.profile).toMatchObject({
      id: "codex-readonly",
      version: 1,
      providerTransport: "codex-app-server",
      model: "gpt-6-astra",
      createdBy: { kind: "human", id: "operator-1" },
    });
    expect(created.profile.providerConfigDigest).toMatch(/^[a-f0-9]{64}$/u);
    const listed = await fetch(`${base}/api/workflow-execution-profiles`, request());
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ profiles: [created.profile] });
    const conflict = await fetch(
      `${base}/api/workflow-execution-profiles`,
      request({
        method: "POST",
        body: JSON.stringify({
          id: "codex-readonly",
          version: 1,
          title: "Codex read-only",
          providerInstanceId: "codex-app-server",
          runtimeAdapter: "codex-cli",
          runtimeMode: "approval-required",
          model: "gpt-5.6-sol",
        }),
      }),
    );
    expect(conflict.status).toBe(409);
  });

  test("starts, reads, and durably responds to a structured decision", async () => {
    const { base } = await harness();
    const startedResponse = await fetch(
      `${base}/api/workflow-runs`,
      request({
        method: "POST",
        body: JSON.stringify({
          workflowId: "decision-workflow",
          inputs: {},
          execution: {
            contextId: "unused",
            providerInstanceId: "unused",
            runtimeMode: "approval-required",
          },
        }),
      }),
    );
    expect(startedResponse.status).toBe(201);
    const started = (await startedResponse.json()) as {
      run: { id: string; status: string; startedBy: unknown };
    };
    expect(started.run).toMatchObject({
      status: "waiting_human",
      startedBy: { kind: "human", id: "operator-1" },
    });
    expect((started as typeof started & { executorSessions: unknown[] }).executorSessions).toEqual(
      [],
    );
    const decisions = await fetch(
      `${base}/api/workflow-runs/${started.run.id}/decisions`,
      request(),
    );
    const decisionBody = (await decisions.json()) as {
      decisions: Array<{ id: string; status: string }>;
    };
    expect(decisionBody.decisions).toHaveLength(1);
    const responded = await fetch(
      `${base}/api/workflow-runs/${started.run.id}/decisions/${decisionBody.decisions[0]!.id}/respond`,
      request({
        method: "POST",
        body: JSON.stringify({ outcomeId: "approve", response: { note: "Ship it" } }),
      }),
    );
    expect(responded.status).toBe(200);
    expect((await responded.json()) as object).toMatchObject({ run: { status: "succeeded" } });
  });

  test("rejects caller-supplied actor fields at the strict wire boundary", async () => {
    const { base } = await harness();
    const response = await fetch(
      `${base}/api/workflow-runs`,
      request({
        method: "POST",
        body: JSON.stringify({
          workflowId: "decision-workflow",
          inputs: {},
          actor: { kind: "system", id: "forged" },
          execution: {
            contextId: "unused",
            providerInstanceId: "unused",
            runtimeMode: "approval-required",
          },
        }),
      }),
    );
    expect(response.status).toBe(400);
  });

  test("starts, projects, and reconciles an invocation tree through the public HTTP boundary", async () => {
    const { base } = await harness();
    const startedResponse = await fetch(
      `${base}/api/workflow-runs`,
      request({
        method: "POST",
        body: JSON.stringify({
          workflowId: "invoke-workflow",
          inputs: {},
          execution: {
            contextId: "unused",
            providerInstanceId: "unused",
            runtimeMode: "approval-required",
          },
        }),
      }),
    );
    expect(startedResponse.status).toBe(201);
    const started = (await startedResponse.json()) as {
      run: {
        id: string;
        status: string;
        control: {
          closure: { root: { workflowId: string } };
          invocations: Array<{ childRunId: string; status: string }>;
        };
      };
    };
    expect(started.run.status).toBe("waiting_child");
    expect(started.run.control.closure.root.workflowId).toBe("invoke-workflow");
    expect(started.run.control.invocations).toHaveLength(1);
    expect(started.run.control.invocations[0]!.status).toBe("running");

    const childRunId = started.run.control.invocations[0]!.childRunId;
    const childResponse = await fetch(`${base}/api/workflow-runs/${childRunId}`, request());
    expect(childResponse.status).toBe(200);
    const child = (await childResponse.json()) as {
      run: { control: { invocations: Array<{ rootRunId: string }> } };
    };
    expect(child.run.control.invocations).toEqual([
      expect.objectContaining({ rootRunId: started.run.id }),
    ]);

    const decisionsResponse = await fetch(
      `${base}/api/workflow-runs/${childRunId}/decisions`,
      request(),
    );
    const decisions = (await decisionsResponse.json()) as {
      decisions: Array<{ id: string }>;
    };
    const responded = await fetch(
      `${base}/api/workflow-runs/${childRunId}/decisions/${decisions.decisions[0]!.id}/respond`,
      request({
        method: "POST",
        body: JSON.stringify({ outcomeId: "approve", response: { note: "Continue tree" } }),
      }),
    );
    expect(responded.status).toBe(200);
    expect((await responded.json()) as object).toMatchObject({ run: { status: "succeeded" } });

    const completedRoot = await fetch(`${base}/api/workflow-runs/${started.run.id}`, request());
    expect((await completedRoot.json()) as object).toMatchObject({
      run: {
        status: "succeeded",
        control: { invocations: [{ childRunId, status: "succeeded" }] },
      },
    });

    const secondStart = await fetch(
      `${base}/api/workflow-runs`,
      request({
        method: "POST",
        body: JSON.stringify({
          workflowId: "invoke-workflow",
          inputs: {},
          execution: {
            contextId: "unused",
            providerInstanceId: "unused",
            runtimeMode: "approval-required",
          },
        }),
      }),
    );
    const second = (await secondStart.json()) as typeof started;
    const secondChildRunId = second.run.control.invocations[0]!.childRunId;
    const cancelled = await fetch(
      `${base}/api/workflow-runs/${secondChildRunId}/cancel`,
      request({ method: "POST", body: JSON.stringify({ reason: "Stop child subtree" }) }),
    );
    expect(cancelled.status).toBe(200);
    expect((await cancelled.json()) as object).toMatchObject({
      run: {
        id: secondChildRunId,
        status: "cancelled",
        control: { invocations: [{ childRunId: secondChildRunId, status: "cancelled" }] },
      },
    });
    const failedParent = await fetch(`${base}/api/workflow-runs/${second.run.id}`, request());
    expect((await failedParent.json()) as object).toMatchObject({
      run: {
        status: "failed",
        control: { invocations: [{ childRunId: secondChildRunId, status: "cancelled" }] },
      },
    });
  });

  test("does not accept caller-selected reconciliation outcomes", async () => {
    const { base } = await harness();
    const response = await fetch(
      `${base}/api/workflow-runs/run-1/steps/step-1/recover`,
      request({
        method: "POST",
        body: JSON.stringify({
          action: "reconcile",
          attempt: 1,
          attemptFence: "attempt-fence",
          effectId: "effect-1",
          idempotencyKey: "reconcile-1",
          reason: "Check the authoritative provider receipt.",
          outcome: "confirmed_succeeded",
        }),
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toMatch(/Unrecognized key.*outcome/u);
  });
});
