import { afterEach, describe, expect, test } from "bun:test";
import type { RecoverWorkflowExecutionRequest } from "@agent-canvas/shared";
import { workflowRecoveryApi } from "./client-workflow-recovery";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("workflow recovery client", () => {
  test("uses the shared fenced recovery route and sends only the strict request body", async () => {
    const calls: Array<{ path: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ path: String(input), init });
      return new Response(JSON.stringify({ run: {}, event: {}, executorSessions: [] }), {
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const request: RecoverWorkflowExecutionRequest = {
      action: "reconcile",
      attempt: 2,
      attemptFence: "fence-2",
      effectId: "effect-2",
      idempotencyKey: "recovery-1",
      reason: "Verify provider state",
    };

    await workflowRecoveryApi.recoverStep("run/1", "step/1", request);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.path).toBe("/api/workflow-runs/run%2F1/steps/step%2F1/recover");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual(request);
    expect(Object.keys(JSON.parse(String(calls[0]?.init?.body))).sort()).toEqual([
      "action",
      "attempt",
      "attemptFence",
      "effectId",
      "idempotencyKey",
      "reason",
    ]);
  });

  test("reads the current run and immutable recovery events through shared routes", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response(JSON.stringify({}), {
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    await workflowRecoveryApi.executionRun("run/1");
    await workflowRecoveryApi.recoveryEvents("run/1");

    expect(calls).toEqual([
      "/api/workflow-runs/run%2F1",
      "/api/workflow-runs/run%2F1/recovery-events",
    ]);
  });
});
