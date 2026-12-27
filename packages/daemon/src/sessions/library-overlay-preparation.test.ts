import { mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type {
  FilesystemContextRecord,
  ProviderInstanceRecord,
  SessionRecord,
  StartSessionRequest,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { persistContext } from "../contexts/store";
import { migrateWorkflowExtraction } from "../db/schema-migrations";
import type { createContextCapabilityGrants } from "../integrations/capability-grants";
import type { createAgentSessionOrchestrationCapabilities } from "./agent-session-orchestration-capabilities";
import {
  createLibraryOverlayPreparation,
  type OverlayPreparationDatabase,
} from "./library-overlay-preparation";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const AT = "2026-08-21T00:00:00.000Z";

function session(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "session-1",
    hostId: "host-a",
    contextId: "context-1",
    runtimeAdapter: "codex-cli",
    status: "running",
    title: "Session",
    prompt: "work",
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  };
}

function providerInstance(overrides: Partial<ProviderInstanceRecord> = {}): ProviderInstanceRecord {
  return {
    id: "codex-cli",
    kind: "codex-cli",
    hostId: "host-a",
    label: "Codex",
    transport: "codex-pty",
    config: {},
    enabled: true,
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  };
}

function neverCalledCapabilityGrants(): ReturnType<typeof createContextCapabilityGrants> {
  const fail = () => {
    throw new Error("must not be called for an ACP-transport session");
  };
  return {
    issueForSession: fail,
    listEligibleForRuntime: fail,
    authorize: fail,
    authorizeSession: fail,
    authorizeSessionProfile: fail,
    revokeSession: fail,
    list: fail,
  } as unknown as ReturnType<typeof createContextCapabilityGrants>;
}

function neverCalledOrchestrationCapabilities(): ReturnType<
  typeof createAgentSessionOrchestrationCapabilities
> {
  const fail = () => {
    throw new Error("must not be called for an ACP-transport session");
  };
  return {
    issue: fail,
    authenticate: fail,
    authorize: fail,
    touchSession: fail,
    revokeSession: fail,
  } as unknown as ReturnType<typeof createAgentSessionOrchestrationCapabilities>;
}

function preparation(
  overrides: {
    dataDir?: string;
    instances?: ProviderInstanceRecord[];
    contextCapabilityGrants?: ReturnType<typeof createContextCapabilityGrants>;
    agentSessionOrchestrationCapabilities?: ReturnType<
      typeof createAgentSessionOrchestrationCapabilities
    >;
    parentProviderInstanceId?: string;
    extractionSessionId?: string;
    context?: FilesystemContextRecord;
  } = {},
) {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  if (overrides.context) persistContext(db, overrides.context);
  if (overrides.extractionSessionId) {
    migrateWorkflowExtraction(db);
    db.prepare(
      `INSERT INTO workflow_extraction_jobs
       (id, idempotency_key, request_digest, target_workflow_id, authoring_context_id,
        launch_idempotency_key, state, generation, source_plan_json, directives_json,
        requested_by_json, authoring_session_id, launch_operation_id,
        orchestration_capability_id, created_at, updated_at)
       VALUES ('extraction-1', 'reserve-1', 'digest-1', 'target-1', 'context-1',
               'workflow-extraction:extraction-1', 'reserved', 1,
               '{"included":[{"kind":"session","sessionId":"source-1"}],"excluded":[]}',
               '{"retain":[],"omit":[]}', '{"kind":"human","id":"human-1"}', ?,
               'launch-1', 'capability-1', ?, ?)`,
    ).run(overrides.extractionSessionId, AT, AT);
  }
  return createLibraryOverlayPreparation({
    db: db as unknown as OverlayPreparationDatabase,
    dataDir: overrides.dataDir ?? "/tmp/agent-canvas-unused",
    port: 4127,
    listProviderInstances: () => overrides.instances ?? [providerInstance()],
    isSupportedProviderInstance: () => true,
    contextCapabilityGrants: overrides.contextCapabilityGrants ?? neverCalledCapabilityGrants(),
    agentSessionOrchestrationCapabilities:
      overrides.agentSessionOrchestrationCapabilities ?? neverCalledOrchestrationCapabilities(),
    providerService: () => ({
      getBinding: () =>
        overrides.parentProviderInstanceId
          ? {
              sessionId: "parent",
              providerInstanceId: overrides.parentProviderInstanceId,
              status: "running",
            }
          : undefined,
    }),
  });
}

describe("createLibraryOverlayPreparation", () => {
  test("resuming a workflow author rotates only its scoped authoring tools and capabilities", async () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-authoring-resume-"));
    roots.push(root);
    mkdirSync(join(root, "workflow-authoring", "workspace"), { recursive: true });
    // Environment enrollment reads clone-local Git configuration.
    expect(
      spawnSync("git", ["init"], { cwd: join(root, "workflow-authoring", "workspace") }).status,
    ).toBe(0);
    const issued: unknown[] = [];
    const prep = preparation({
      dataDir: root,
      parentProviderInstanceId: "claude-sdk",
      contextCapabilityGrants: {
        ...neverCalledCapabilityGrants(),
        revokeSession: () => {},
      },
      instances: [
        providerInstance({ id: "claude-sdk", kind: "claude-code", transport: "claude-sdk" }),
      ],
      context: {
        id: "context-1",
        hostId: "host-a",
        path: join(root, "workflow-authoring", "workspace"),
        type: "controlled_workspace",
        label: "Authoring",
        managedBy: "agent-canvas",
        createdAt: AT,
        lastUsedAt: AT,
      },
      agentSessionOrchestrationCapabilities: {
        revokeSession: async () => {},
        issue: (_session: SessionRecord, options: unknown) => {
          issued.push(options);
          return {
            capability: { id: `grant-${issued.length}` },
            token: `private-authoring-capability-${issued.length}`,
          };
        },
      } as unknown as ReturnType<typeof createAgentSessionOrchestrationCapabilities>,
    });
    const record = session({ runtimeAdapter: "claude-code" });
    await prep.prepareLocalLibraryOverlay(record, {
      runtimeAdapter: "claude-code",
      prompt: "Author a workflow",
      providerInstanceId: "claude-sdk",
      reservedSessionId: record.id,
      workflowAuthoring: { proposalId: "proposal", ownerHostId: "controller" },
    });
    const path = join(root, "runtime/library-overlays/session-1/plugin/.mcp.json");
    expect(readFileSync(path, "utf8")).toContain("Bearer private-authoring-capability-1");
    await prep.prepareAmendedLibraryOverlay(record);
    const mcp = JSON.parse(readFileSync(path, "utf8"));
    expect(Object.keys(mcp.mcpServers)).toEqual(["agent-canvas"]);
    expect(mcp.mcpServers["agent-canvas"]).toMatchObject({
      url: "http://127.0.0.1:4127/mcp/workflow-authoring",
      headers: { authorization: "Bearer private-authoring-capability-2" },
    });
    expect(issued).toEqual([
      { operations: ["workflow.authoring.read", "workflow.authoring.update"] },
      { operations: ["workflow.authoring.read", "workflow.authoring.update"] },
    ]);
    // Revalidating the durable binding also rejects attempts to add generic tools.
    record.launchOptions!.libraryOverlay!.items.push({ kind: "mcp", assetId: "unrelated" });
    await expect(prep.prepareAmendedLibraryOverlay(record)).rejects.toThrow(
      "cannot inherit unrelated",
    );
    expect(issued).toHaveLength(2);
  });

  test.each(["missing", "outside-root", "unmanaged", "wrong-reservation"])(
    "workflow authoring rejects %s workspace authority before issuing capabilities",
    async (invalid) => {
      const dataDir = "/tmp/agent-canvas-authoring-validation";
      const prep = preparation({
        dataDir,
        context:
          invalid === "missing"
            ? undefined
            : {
                id: "context-1",
                hostId: "host-a",
                path:
                  invalid === "outside-root"
                    ? "/tmp/unapproved-project"
                    : join(dataDir, "workflow-authoring", "workspace"),
                type: "controlled_workspace",
                label: "Authoring",
                managedBy: invalid === "unmanaged" ? undefined : "agent-canvas",
                createdAt: AT,
                lastUsedAt: AT,
              },
      });
      await expect(
        prep.prepareLocalLibraryOverlay(session(), {
          runtimeAdapter: "codex-cli",
          prompt: "Author a workflow",
          reservedSessionId: invalid === "wrong-reservation" ? "other-session" : "session-1",
          workflowAuthoring: { proposalId: "proposal", ownerHostId: "controller" },
        }),
      ).rejects.toThrow("exact managed workspace and reserved session");
    },
  );

  test("resolveLocalLibraryOverlay passes an undefined request through unchanged", async () => {
    expect(preparation().resolveLocalLibraryOverlay(undefined)).toBeUndefined();
  });

  test("prepareLocalLibraryOverlay rejects an unknown provider instance", async () => {
    const prep = preparation({ instances: [] });
    const request: StartSessionRequest = { runtimeAdapter: "codex-cli", prompt: "go" };
    await expect(prep.prepareLocalLibraryOverlay(session(), request)).rejects.toThrow(
      "Unknown provider instance",
    );
  });

  test("OpenCode materializes a session-scoped orchestration grant and rollback removes credentials", async () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-acp-preparation-"));
    roots.push(root);
    const revoked: string[] = [];
    const grant = { capability: { id: "grant-1" }, token: "private-agent-capability" };
    const prep = preparation({
      dataDir: root,
      instances: [
        providerInstance({ id: "acp-instance", kind: "opencode", transport: "opencode-sdk" }),
      ],
      contextCapabilityGrants: {
        revokeSession: (id: string) => revoked.push(id),
      } as unknown as ReturnType<typeof createContextCapabilityGrants>,
      agentSessionOrchestrationCapabilities: {
        issue: () => grant,
        revokeSession: async (id: string) => {
          revoked.push(id);
        },
      } as unknown as ReturnType<typeof createAgentSessionOrchestrationCapabilities>,
    });
    const record = session();
    const prepared = await prep.prepareLocalLibraryOverlay(record, {
      runtimeAdapter: "codex-cli",
      prompt: "go",
      providerInstanceId: "acp-instance",
    });
    const path = join(root, "runtime/library-overlays/session-1/generic-mcps.json");
    expect(readFileSync(path, "utf8")).toContain("Bearer private-agent-capability");
    expect(JSON.stringify(record)).not.toContain("private-agent-capability");
    expect(grant.token).toBe("");
    prepared!.rollback();
    expect(existsSync(path)).toBe(false);
    expect(revoked).toEqual(["session-1", "session-1"]);
  });

  test("OpenCode live grant rejection revokes the already-issued orchestration credential", async () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-acp-preparation-"));
    roots.push(root);
    const revoked: string[] = [];
    const grant = { capability: { id: "grant-1" }, token: "private-agent-capability" };
    const prep = preparation({
      dataDir: root,
      instances: [
        providerInstance({ id: "acp-instance", kind: "opencode", transport: "opencode-sdk" }),
      ],
      contextCapabilityGrants: {
        issueForSession: () => {
          throw new Error("Capability profile denied");
        },
        revokeSession: (id: string) => revoked.push(id),
      } as unknown as ReturnType<typeof createContextCapabilityGrants>,
      agentSessionOrchestrationCapabilities: {
        issue: () => grant,
        revokeSession: async (id: string) => {
          revoked.push(id);
        },
      } as unknown as ReturnType<typeof createAgentSessionOrchestrationCapabilities>,
    });
    await expect(
      prep.prepareLocalLibraryOverlay(session(), {
        runtimeAdapter: "codex-cli",
        prompt: "go",
        providerInstanceId: "acp-instance",
        liveCapabilities: [
          { integrationInstanceId: "integration-1", capabilityProfileIds: ["p1"] },
        ],
      }),
    ).rejects.toThrow("Capability profile denied");
    expect(grant.token).toBe("");
    expect(revoked).toEqual(["session-1", "session-1"]);
    expect(existsSync(join(root, "runtime/library-overlays/session-1"))).toBe(false);
  });

  test("OpenCode fork gets a separate private grant owned by the child", async () => {
    const root = mkdtempSync(join(tmpdir(), "canvas-acp-preparation-"));
    roots.push(root);
    const issued: string[] = [];
    const prep = preparation({
      dataDir: root,
      instances: [
        providerInstance({ id: "acp-instance", kind: "opencode", transport: "opencode-sdk" }),
      ],
      parentProviderInstanceId: "acp-instance",
      agentSessionOrchestrationCapabilities: {
        issue: (record: SessionRecord) => {
          issued.push(record.id);
          return { capability: { id: "child-grant" }, token: "private-child-capability" };
        },
        revokeSession: async () => {},
      } as unknown as ReturnType<typeof createAgentSessionOrchestrationCapabilities>,
    });
    const cleanup = await prep.prepareLocalForkLibraryOverlay(
      session({ id: "child" }),
      session({ id: "parent" }),
    );
    expect(issued).toEqual(["child"]);
    expect(
      readFileSync(join(root, "runtime/library-overlays/child/generic-mcps.json"), "utf8"),
    ).toContain("private-child-capability");
    expect(existsSync(join(root, "runtime/library-overlays/parent"))).toBe(false);
    cleanup!();
    expect(existsSync(join(root, "runtime/library-overlays/child"))).toBe(false);
  });

  test("prepareLocalForkLibraryOverlay rejects an unknown provider instance", async () => {
    const prep = preparation({ instances: [] });
    const parent = session({ id: "parent" });
    const child = session({ id: "child" });
    await expect(prep.prepareLocalForkLibraryOverlay(child, parent)).rejects.toThrow(
      "Unknown provider instance",
    );
  });

  test("bound extraction sessions cannot fork or rotate into generic capabilities", async () => {
    const prep = preparation({ extractionSessionId: "parent" });
    await expect(
      prep.prepareLocalLibraryOverlay(session({ id: "parent" }), {
        runtimeAdapter: "codex-cli",
        prompt: "generic restart",
      }),
    ).rejects.toThrow("cannot be recreated with generic capabilities");
    await expect(
      prep.prepareLocalForkLibraryOverlay(session({ id: "child" }), session({ id: "parent" })),
    ).rejects.toThrow("cannot be forked into broader agents");
    await expect(
      prep.prepareAmendedLibraryOverlay(
        session({
          id: "parent",
          launchOptions: { libraryOverlay: { items: [] } },
        }),
      ),
    ).rejects.toThrow("cannot rotate into the generic amended overlay");
  });
});
