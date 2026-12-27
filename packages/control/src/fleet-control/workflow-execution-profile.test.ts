import { expect, test } from "bun:test";
import type { ProviderInstanceRecord, WorkflowExecutionProfile } from "@agent-canvas/shared";
import { executionProfileRequest } from "./workflow-execution-profile";

const provider: ProviderInstanceRecord = {
  id: "codex-app-server",
  kind: "codex-cli",
  transport: "codex-app-server",
  label: "Codex (app-server)",
  hostId: "host",
  config: {},
  enabled: true,
  createdAt: "",
  updatedAt: "",
};

test("a provider's first workflow profile uses its current model and asks before acting", () => {
  expect(
    executionProfileRequest(
      provider,
      { models: [{ id: "a", name: "A" }], currentModel: "gpt-5.5" },
      [],
    ),
  ).toEqual({
    id: "workflow-codex-app-server",
    version: 1,
    title: "Codex (app-server)",
    providerInstanceId: "codex-app-server",
    runtimeAdapter: "codex-cli",
    runtimeMode: "approval-required",
    model: "gpt-5.5",
  });
});

test("profiles are immutable, so a new one takes the next version", () => {
  const existing = [{ id: "workflow-codex-app-server", version: 2 }] as WorkflowExecutionProfile[];
  const request = executionProfileRequest(provider, { models: [{ id: "a", name: "A" }] }, existing);
  expect(request).toMatchObject({ version: 3, model: "a" });
});

test("a provider without a model is explained, not sent", () => {
  expect(executionProfileRequest(provider, { models: [] }, [])).toEqual({
    error:
      "Codex (app-server) doesn't list its models, so an agent step can't pin one. Choose a provider that does, such as Codex, in Settings → Workflows.",
  });
});
