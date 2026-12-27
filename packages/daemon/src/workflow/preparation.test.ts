import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { WorkflowExecutableDocumentV5 } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createWorkflowHeraldManagementService } from "./herald-management";
import { createGenericWebhookTriggerService } from "./generic-webhook-trigger-v3";
import { createWorkflowPreparation } from "./preparation";

test("a definition and selected version cannot substitute for actual runtime and trigger preparation", () => {
  const db = new Database(":memory:");
  try {
    initializeDaemonDatabase(db);
    const herald = createWorkflowHeraldManagementService({
      db,
      localHostId: "host",
      resolveCredential: () => {
        throw new Error("No credential should be read");
      },
      assertLocalWritable: () => undefined,
    });
    const preparation = createWorkflowPreparation({
      db,
      hostId: "host",
      herald,
      webhooks: createGenericWebhookTriggerService({ db }),
      contexts: () => [
        {
          id: "checkout",
          hostId: "host",
          path: "/project",
          type: "repo_main",
          label: "Project",
          createdAt: "",
          lastUsedAt: "",
        },
      ],
      providers: () => [
        {
          id: "provider",
          hostId: "host",
          kind: "codex-cli",
          transport: "codex-app-server",
          label: "Codex",
          config: {},
          enabled: true,
          createdAt: "",
          updatedAt: "",
        },
      ],
      credentialAvailable: () => false,
      resolveCredential: async () => {
        throw new Error("No credential should be read");
      },
      authorizeRegistration: async () => {
        throw new Error("No registration should run during a readiness read");
      },
    });
    const document: WorkflowExecutableDocumentV5 = {
      documentSchemaVersion: 5,
      title: "Release",
      inputs: [{ id: "branch", required: true, schema: { type: "string" } }],
      outputs: [],
      dataBindings: [],
      policies: { failureMode: "fail_fast" },
      triggers: [
        {
          id: "merged",
          kind: "external_event",
          integrationId: "github",
          eventContract: { capabilityId: "github.pull_request.merged", version: 1 },
          predicates: [],
          inputBindings: [],
          runtimePolicy: {
            profile: { id: "old-profile", version: 1 },
            context: { kind: "fixed", contextId: "checkout" },
          },
          correlation: { kind: "event" },
          lateDelivery: { maxAgeMs: 1000 },
        },
      ],
      steps: [
        {
          id: "plan",
          kind: "event_loop",
          title: "Plan",
          dependsOn: [],
          dependencyJoin: { kind: "all" },
          inputPorts: [],
          outputPorts: [],
          handlers: [],
          batchSize: 10,
          completion: { kind: "approval" },
          handlerBudget: { timeoutMs: 1000, maxChildRuns: 1 },
        },
      ],
      primitives: {
        state: [],
        schedules: [],
        events: [],
        webhooks: [{ triggerId: "merged", eventType: "merged" }],
        admission: { kind: "start_or_signal", maxPendingEvents: 10 },
      },
    };
    expect(preparation.checks("owner", document).map((check) => [check.id, check.status])).toEqual([
      ["runtime", "blocked"],
      ["merged", "blocked"],
    ]);
    document.primitives.runtime = {
      execution: {
        contextId: "checkout",
        providerInstanceId: "provider",
        runtimeMode: "approval-required",
      },
      inputs: {},
    };
    expect(preparation.checkRuntime(document).status).toBe("blocked");
    document.primitives.runtime.inputs = { branch: "main" };
    expect(preparation.checkRuntime(document).status).toBe("ready");
    expect(preparation.issues("owner", document)).toHaveLength(1);
    expect(preparation.receptionEnabled(document)).toBe(false);
    document.primitives.runtime.execution.contextId = "unknown";
    expect(preparation.checkRuntime(document)).toMatchObject({
      status: "blocked",
      message: "Choose an available checkout on the workflow's host.",
    });
  } finally {
    db.close();
  }
});
