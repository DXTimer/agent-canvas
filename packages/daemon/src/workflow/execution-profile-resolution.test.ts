import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  canonicalWorkflowJson,
  type ProviderInstanceRecord,
  type WorkflowExecutionProfile,
} from "@agent-canvas/shared";
import { workflowExecutionProfileDigest } from "./execution-profile-store";
import { resolveWorkflowExecutionProfile } from "./execution-profile-resolution";

const provider = (config = {}): ProviderInstanceRecord => ({
  id: "codex-app-server",
  hostId: "local",
  kind: "codex-cli",
  transport: "codex-app-server",
  label: "Codex",
  config,
  enabled: true,
  createdAt: "2026-09-09T00:00:00.000Z",
  updatedAt: "2026-09-09T00:00:00.000Z",
});

function profile(): WorkflowExecutionProfile {
  const core = {
    id: "codex-readonly",
    version: 1,
    title: "Codex read-only",
    providerInstanceId: "codex-app-server",
    providerTransport: "codex-app-server",
    providerConfigDigest: createHash("sha256").update(canonicalWorkflowJson({})).digest("hex"),
    runtimeAdapter: "codex-cli" as const,
    runtimeMode: "approval-required" as const,
    model: "gpt-6-astra",
  };
  return {
    ...core,
    digest: workflowExecutionProfileDigest(core),
    createdBy: { kind: "human", id: "founder" },
    createdAt: "2026-09-09T00:00:00.000Z",
  };
}

describe("workflow execution profile resolution", () => {
  test("selects the exact provider, transport, mode, model, and config digest", () => {
    const pinned = profile();
    const selected = resolveWorkflowExecutionProfile({
      reference: { id: pinned.id, version: pinned.version },
      profileId: pinned.id,
      execution: {
        contextId: "context-1",
        providerInstanceId: pinned.providerInstanceId,
        runtimeAdapter: pinned.runtimeAdapter,
        runtimeMode: pinned.runtimeMode,
      },
      profiles: { get: () => pinned },
      getProviderInstance: () => provider(),
    });
    expect(selected).toMatchObject({
      profile: pinned,
      provider: { id: pinned.providerInstanceId, transport: pinned.providerTransport },
      providerConfigDigest: pinned.providerConfigDigest,
      runtimeAdapter: pinned.runtimeAdapter,
      runtimeMode: pinned.runtimeMode,
      model: pinned.model,
    });
  });

  test("rejects provider configuration drift under the same profile version", () => {
    const pinned = profile();
    expect(() =>
      resolveWorkflowExecutionProfile({
        reference: { id: pinned.id, version: pinned.version },
        profileId: pinned.id,
        execution: {
          contextId: "context-1",
          providerInstanceId: pinned.providerInstanceId,
          runtimeMode: pinned.runtimeMode,
        },
        profiles: { get: () => pinned },
        getProviderInstance: () => provider({ model: "changed-out-of-band" }),
      }),
    ).toThrow("provider configuration drifted");
  });
});
