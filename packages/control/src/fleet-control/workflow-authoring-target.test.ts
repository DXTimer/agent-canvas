import { describe, expect, test } from "bun:test";
import type { FilesystemContextRecord, ProviderInstanceRecord } from "@agent-canvas/shared";
import {
  readWorkflowAuthoringTargetPreference,
  resolveWorkflowAuthoringTarget,
  writeWorkflowAuthoringTargetPreference,
} from "./workflow-authoring-target";

const provider = (id: string, hostId: string, enabled = true) =>
  ({
    id,
    hostId,
    kind: "codex-cli",
    label: id,
    transport: "codex-app-server",
    config: {},
    enabled,
    createdAt: "2026-09-09T00:00:00.000Z",
    updatedAt: "2026-09-09T00:00:00.000Z",
  }) as ProviderInstanceRecord;

const context = (
  id: string,
  hostId: string,
  type: FilesystemContextRecord["type"] = "repo_worktree",
) =>
  ({
    id,
    hostId,
    type,
    label: id,
    path: `/work/${id}`,
    createdAt: "2026-09-09T00:00:00.000Z",
    lastUsedAt: "2026-09-09T00:00:00.000Z",
  }) as FilesystemContextRecord;

function memoryStorage() {
  const entries = new Map<string, string>();
  return {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
  };
}

describe("workflow authoring target", () => {
  test("keeps an explicit eligible provider and managed context across refreshed data", () => {
    const providers = [provider("codex", "host-codex"), provider("claude-sdk", "host-claude")];
    const target = resolveWorkflowAuthoringTarget({
      providerInstances: [...providers].reverse(),
      contexts: [context("repo-context", "host-codex"), context("managed-context", "host-codex")],
      preference: { providerInstanceId: "codex", contextId: "managed-context" },
    });

    expect(target.error).toBeUndefined();
    expect(target.provider?.id).toBe("codex");
    expect(target.context?.id).toBe("managed-context");

    const storage = memoryStorage();
    writeWorkflowAuthoringTargetPreference(
      { providerInstanceId: "codex", contextId: "managed-context" },
      storage,
    );
    expect(readWorkflowAuthoringTargetPreference(storage)).toEqual({
      providerInstanceId: "codex",
      contextId: "managed-context",
    });
  });

  test("does not substitute another host when an explicit context becomes unavailable", () => {
    const target = resolveWorkflowAuthoringTarget({
      providerInstances: [provider("codex", "host-codex"), provider("claude-sdk", "host-claude")],
      contexts: [context("claude-context", "host-claude")],
      preference: { providerInstanceId: "codex", contextId: "managed-context" },
    });

    expect(target.provider?.id).toBe("codex");
    expect(target.context).toBeUndefined();
    expect(target.error).toContain("Selected authoring context is unavailable");
  });
});
