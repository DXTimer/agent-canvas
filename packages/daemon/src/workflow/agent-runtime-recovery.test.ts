import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { canonicalWorkflowJson, type WorkflowEffectRecord } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import {
  createWorkflowAgentRuntimeRecoveryCoordinator,
  WORKFLOW_AGENT_RUNTIME_RECONCILER,
} from "./agent-runtime-recovery";
import { createWorkflowAgentExecutionStore } from "./agent-runtime-store";
import type { ResolvedWorkflowAgentEffect } from "./agent-runtime-contract";

const T0 = "2026-09-09T04:00:00.000Z";

function digest(value: unknown) {
  return createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex");
}

function request(effectId: string, attempt = 1): ResolvedWorkflowAgentEffect {
  const effect: WorkflowEffectRecord = {
    id: effectId,
    runId: "run-1",
    stepId: "agent-1",
    effect: {
      kind: "run_agent_step",
      runId: "run-1",
      stepId: "agent-1",
      attempt,
      objective: "Return the exact structured result.",
      headSha: "a".repeat(40),
    },
    status: "completed",
    attempts: 1,
    availableAt: T0,
    enqueuedAt: T0,
    updatedAt: T0,
    completedAt: T0,
  };
  return {
    effect,
    stepId: "agent-1",
    attempt,
    objective: "Return the exact structured result.",
    inputs: {},
    execution: {
      hostId: "host-1",
      contextId: "context-1",
      runtimeAdapter: "codex-cli",
      providerInstanceId: "codex-app-server",
      providerTransport: "codex-app-server",
      providerConfigDigest: "b".repeat(64),
      runtimeMode: "approval-required",
      capabilityReferences: [{ capabilityId: "workspace.read", version: 2 }],
      skillReferences: [],
      mcpReferences: [],
      authority: { mode: "read_only" },
      limits: {},
    },
    resultContract: {
      acceptance: "accept_valid_report",
      outputSchema: {
        type: "object",
        properties: { value: { type: "string" } },
        required: ["value"],
        additionalProperties: false,
      },
    },
  };
}

function target(effectId: string, attemptFence: string) {
  return {
    runId: "run-1",
    stepId: "agent-1",
    attempt: 1,
    attemptFence,
    effectId,
    idempotencyKey: `reconcile-${effectId}`,
  };
}

describe("canonical workflow agent runtime recovery", () => {
  test("confirms an exact structured result without launching or mutating execution", async () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    const executions = createWorkflowAgentExecutionStore({ db });
    const prepared = executions.prepare({
      id: "execution-1",
      attemptFence: "fence-1",
      request: request("effect-1"),
      createdAt: T0,
    }).execution;
    const result = {
      version: 1 as const,
      status: "succeeded" as const,
      summary: "Provider completed with a valid structured result.",
      outputs: { value: "done" },
    };
    executions.update(
      prepared.id,
      prepared.attemptFence,
      {
        state: "unknown_completion",
        sessionId: "session-1",
        boundaryEvent: { type: "turn_completed", timestamp: T0 },
        result,
        resultDigest: digest(result),
        failureClass: "unknown_completion",
        completedAt: T0,
      },
      T0,
    );
    const coordinator = createWorkflowAgentRuntimeRecoveryCoordinator({
      executions: { findByEffect: executions.getByEffect },
      now: () => T0,
    });

    const reconciled = await coordinator.reconcile!(target("effect-1", "fence-1"));
    expect(reconciled.reconciler).toEqual(WORKFLOW_AGENT_RUNTIME_RECONCILER);
    expect(reconciled.resolution).toEqual({
      outcome: "confirmed_succeeded",
      result,
      resultDigest: digest(result),
    });
    expect(reconciled.receipt).toMatchObject({
      kind: "reconciliation",
      source: "workflow-agent-runtime",
      reference: "execution-1",
      observedAt: T0,
    });
    expect(reconciled.receipt.digest).toMatch(/^[a-f0-9]{64}$/u);
    expect(executions.list()).toHaveLength(1);
    expect(executions.get("execution-1")?.state).toBe("unknown_completion");
    db.close();
  });

  test("keeps missing, stale, cancelled, or malformed records unknown", async () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    const executions = createWorkflowAgentExecutionStore({ db });
    const prepared = executions.prepare({
      id: "execution-2",
      attemptFence: "fence-2",
      request: request("effect-2"),
      createdAt: T0,
    }).execution;
    executions.update(
      prepared.id,
      prepared.attemptFence,
      { state: "cancelled", completedAt: T0 },
      T0,
    );
    const coordinator = createWorkflowAgentRuntimeRecoveryCoordinator({
      executions: { findByEffect: executions.getByEffect },
      now: () => T0,
    });

    expect(
      (await coordinator.reconcile!(target("missing-effect", "missing-fence"))).resolution,
    ).toEqual({ outcome: "still_unknown" });
    expect((await coordinator.reconcile!(target("effect-2", "stale-fence"))).resolution).toEqual({
      outcome: "still_unknown",
    });
    expect((await coordinator.reconcile!(target("effect-2", "fence-2"))).resolution).toEqual({
      outcome: "still_unknown",
    });

    const malformed = executions.prepare({
      id: "execution-3",
      attemptFence: "fence-3",
      request: request("effect-3"),
      createdAt: T0,
    }).execution;
    executions.update(
      malformed.id,
      malformed.attemptFence,
      {
        state: "succeeded",
        sessionId: "session-3",
        boundaryEvent: { type: "turn_completed", timestamp: T0 },
        result: {
          version: 1,
          status: "succeeded",
          summary: "Digest was corrupted.",
          outputs: { value: "done" },
        },
        resultDigest: "0".repeat(64),
        completedAt: T0,
      },
      T0,
    );
    expect((await coordinator.reconcile!(target("effect-3", "fence-3"))).resolution).toEqual({
      outcome: "still_unknown",
    });
    db.close();
  });
});
