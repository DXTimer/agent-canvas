import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LibraryManagedSkill } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { writeManagedSkillPayload } from "../library/managed-skill-files";
import { persistManagedSkill } from "../library/managed-skill-store";
import { persistMcpDefinition } from "../library/mcp-registry-store";
import {
  resolveWorkflowAssets,
  resolveWorkflowCapabilities,
  workflowCapabilityDigest,
  WORKFLOW_AGENT_CAPABILITIES,
} from "./execution-dependencies";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const dataDir = join(tmpdir(), `workflow-dependencies-${crypto.randomUUID()}`);
  mkdirSync(dataDir, { recursive: true });
  roots.push(dataDir);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const skill: LibraryManagedSkill = {
    id: "managed-summary",
    skillId: "summary",
    name: "summary",
    desc: "Produce a bounded summary",
    revision: "revision-7",
    files: ["SKILL.md"],
    ownerHostId: "host-a",
    sourceVariantIds: [],
    createdAt: "2026-09-09T00:00:00.000Z",
    updatedAt: "2026-09-09T00:00:00.000Z",
  };
  writeManagedSkillPayload({
    dataDir,
    assetId: skill.id,
    replace: false,
    payload: {
      name: skill.name,
      desc: skill.desc,
      files: [
        {
          path: "SKILL.md",
          content: Buffer.from("Return a concise summary.\n").toString("base64"),
        },
      ],
    },
  });
  persistManagedSkill(db, skill);
  persistMcpDefinition(db, {
    id: "readonly-tools",
    name: "readonly-tools",
    desc: "Read-only tools",
    transport: "stdio",
    source: "discovered",
    repo: null,
    version: "2.1.0",
    command: "readonly-tools",
    args: ["serve"],
    env: [],
    headers: [],
    rawConfigs: {},
    secretRequirements: [{ id: "token", kind: "env", key: "TOKEN" }],
    discoveredFrom: ["codex:fixture"],
    createdAt: skill.createdAt,
    updatedAt: skill.updatedAt,
  });
  return { db, dataDir, skill };
}

describe("workflow execution dependency resolution", () => {
  test("resolves registered capability schema, effect, access, and digest", () => {
    const [resolved] = resolveWorkflowCapabilities({
      references: [{ capabilityId: "workspace.read", version: 1 }],
      authority: { mode: "read_only" },
      providerTransport: "codex-app-server",
      runtimeMode: "approval-required",
    });
    expect(resolved).toEqual({
      ...WORKFLOW_AGENT_CAPABILITIES[0],
      digest: workflowCapabilityDigest(WORKFLOW_AGENT_CAPABILITIES[0]!),
    });
    expect(() =>
      resolveWorkflowCapabilities({
        references: [{ capabilityId: "workspace.read", version: 1 }],
        authority: { mode: "workspace_write" },
        providerTransport: "codex-app-server",
        runtimeMode: "auto-accept-edits",
      }),
    ).toThrow("not enforceable");
    const [recoverable] = resolveWorkflowCapabilities({
      references: [{ capabilityId: "workspace.read", version: 2 }],
      authority: { mode: "read_only" },
      providerTransport: "codex-app-server",
      runtimeMode: "approval-required",
    });
    expect(resolved?.recovery?.reconciliation).toEqual({ kind: "unsupported" });
    expect(recoverable?.recovery?.reconciliation).toEqual({
      kind: "registered",
      reconcilerId: "agent_runtime.structured_result",
      version: 1,
    });
    const [executable] = resolveWorkflowCapabilities({
      references: [{ capabilityId: "workspace.execute", version: 1 }],
      authority: { mode: "workspace_write" },
      providerTransport: "claude-sdk",
      runtimeMode: "approval-required",
    });
    expect(executable).toMatchObject({
      capabilityId: "workspace.execute",
      version: 1,
      effect: "workspace_write",
      recovery: {
        retrySafety: "never",
        reconciliation: {
          kind: "registered",
          reconcilerId: "agent_runtime.structured_result",
          version: 1,
        },
      },
    });
  });

  test("pins exact managed-skill payload and credential-free MCP definition digests", () => {
    const { db, dataDir, skill } = fixture();
    const resolved = resolveWorkflowAssets({
      db,
      dataDir,
      hostId: "host-a",
      skills: [{ id: skill.id, version: skill.revision }],
      mcps: [{ id: "readonly-tools", version: "2.1.0" }],
    });
    expect(resolved).toEqual([
      { kind: "skill", id: skill.id, version: skill.revision, digest: expect.any(String) },
      { kind: "mcp", id: "readonly-tools", version: "2.1.0", digest: expect.any(String) },
    ]);
    expect(resolved.every((asset) => /^[a-f0-9]{64}$/u.test(asset.digest))).toBe(true);
    expect(() =>
      resolveWorkflowAssets({
        db,
        dataDir,
        hostId: "host-a",
        skills: [{ id: skill.id, version: "revision-8" }],
        mcps: [],
      }),
    ).toThrow("expected revision-8");
    db.close();
  });
});
