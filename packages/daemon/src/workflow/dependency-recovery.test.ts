import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LibraryManagedSkill, ProviderInstanceRecord } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import type { HostCredentialBroker } from "../integrations/credential-broker";
import { writeManagedSkillPayload } from "../library/managed-skill-files";
import { persistManagedSkill } from "../library/managed-skill-store";
import { getMcpDefinition, persistMcpDefinition } from "../library/mcp-registry-store";
import { pinnedMcpDefinitionDigest } from "../library/pinned-asset-digest";
import { providerInstanceConfigDigest } from "../sessions/provider-runtime/provider-launch-expectation";
import { insertProviderInstance } from "../sessions/store";
import {
  createWorkflowDependencyRecoveryCoordinator,
  workflowCredentialBindingDigest,
} from "./dependency-recovery";
import {
  resolveWorkflowAssets,
  workflowCapabilityDigest,
  WORKFLOW_AGENT_CAPABILITIES,
} from "./execution-dependencies";
import { createWorkflowExecutionProfileStore } from "./execution-profile-store";

const AT = "2026-09-09T05:00:00.000Z";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const dataDir = join(tmpdir(), `workflow-dependency-recovery-${crypto.randomUUID()}`);
  mkdirSync(dataDir, { recursive: true });
  roots.push(dataDir);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const provider: ProviderInstanceRecord = {
    id: "claude-recovery",
    kind: "claude-code",
    hostId: "host-1",
    label: "Claude recovery",
    transport: "claude-sdk",
    config: { executablePath: "/opt/claude" },
    enabled: true,
    createdAt: AT,
    updatedAt: AT,
  };
  insertProviderInstance(db, provider);
  const profiles = createWorkflowExecutionProfileStore({ db, now: () => AT });
  const profile = profiles.create({
    id: "claude-execute",
    version: 1,
    title: "Claude execute",
    providerInstanceId: provider.id,
    providerTransport: provider.transport,
    providerConfigDigest: providerInstanceConfigDigest(provider),
    runtimeAdapter: provider.kind,
    runtimeMode: "approval-required",
    model: "claude-sonnet-4-5",
    actor: { kind: "system", id: "test" },
  });
  const broker: Pick<HostCredentialBroker, "ownsRef" | "profileIdForRef" | "status"> = {
    ownsRef: (secretRef) => secretRef.startsWith("vault:v1:"),
    profileIdForRef: (secretRef) => {
      if (!secretRef.startsWith("vault:v1:")) throw new Error("Wrong broker.");
      return "vault-primary";
    },
    status: () => ({
      backend: "encrypted_vault",
      available: true,
      hostBound: true,
      portable: false,
      defaultProfileId: "vault-primary",
      profiles: [
        {
          id: "vault-primary",
          kind: "encrypted_vault",
          location: "daemon",
          hostBinding: "required",
          onlineRequired: false,
          bootstrap: "device_secret",
          capabilities: ["put", "read", "delete"],
          available: true,
        },
      ],
    }),
  };
  const coordinator = createWorkflowDependencyRecoveryCoordinator({
    db,
    dataDir,
    hostId: "host-1",
    profiles,
    credentialBroker: broker,
    now: () => AT,
  });
  return { db, dataDir, provider, profile, profiles, coordinator };
}

function recheck(
  coordinator: ReturnType<typeof createWorkflowDependencyRecoveryCoordinator>,
  dependency: Parameters<
    ReturnType<typeof createWorkflowDependencyRecoveryCoordinator>["recheckDependency"]
  >[0]["dependency"],
  idempotencyKey = "dependency-recheck-1",
) {
  return coordinator.recheckDependency({
    runId: "run-1",
    stepId: "step-1",
    attempt: 1,
    dependency,
    idempotencyKey,
  });
}

describe("workflow dependency recovery coordinator", () => {
  test("rechecks exact capability, provider, and profile identities", async () => {
    const { db, provider, profile, coordinator } = fixture();
    const capability = WORKFLOW_AGENT_CAPABILITIES.find(
      (candidate) => candidate.capabilityId === "workspace.execute" && candidate.version === 1,
    )!;
    expect(
      await recheck(coordinator, {
        kind: "capability",
        id: capability.capabilityId,
        version: String(capability.version),
        digest: workflowCapabilityDigest(capability),
      }),
    ).toMatchObject({ satisfied: true, receipt: { kind: "dependency_recheck" } });
    expect(
      await recheck(coordinator, {
        kind: "provider",
        id: provider.id,
        digest: providerInstanceConfigDigest(provider),
      }),
    ).toMatchObject({ satisfied: true });
    expect(
      await recheck(coordinator, {
        kind: "profile",
        id: profile.id,
        version: String(profile.version),
        digest: profile.digest,
      }),
    ).toMatchObject({ satisfied: true });

    db.prepare("UPDATE provider_instances SET enabled = 0 WHERE id = ?").run(provider.id);
    expect(
      await recheck(coordinator, {
        kind: "profile",
        id: profile.id,
        version: String(profile.version),
        digest: profile.digest,
      }),
    ).toMatchObject({ satisfied: false });
    expect(
      await recheck(coordinator, {
        kind: "capability",
        id: capability.capabilityId,
        version: String(capability.version),
      }),
    ).toMatchObject({ satisfied: false });
    db.close();
  });

  test("rechecks real managed-skill and MCP catalog records at their pinned bytes", async () => {
    const { db, dataDir, coordinator } = fixture();
    const skill: LibraryManagedSkill = {
      id: "managed-summary",
      skillId: "summary",
      name: "summary",
      desc: "Produce a bounded summary",
      revision: "revision-7",
      files: ["SKILL.md"],
      ownerHostId: "host-1",
      sourceVariantIds: [],
      createdAt: AT,
      updatedAt: AT,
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
    const mcp = {
      id: "readonly-tools",
      name: "readonly-tools",
      desc: "Read-only tools",
      transport: "stdio" as const,
      source: "discovered" as const,
      repo: null,
      version: "2.1.0",
      command: "readonly-tools",
      args: ["serve"],
      env: [],
      headers: [],
      rawConfigs: {},
      secretRequirements: [],
      discoveredFrom: ["codex:fixture"],
      createdAt: AT,
      updatedAt: AT,
    };
    persistMcpDefinition(db, mcp);
    const storedMcp = getMcpDefinition(db, mcp.id)!;
    const assets = resolveWorkflowAssets({
      db,
      dataDir,
      hostId: "host-1",
      skills: [{ id: skill.id, version: skill.revision }],
      mcps: [],
    });
    expect(
      await recheck(coordinator, {
        kind: "skill",
        id: skill.id,
        version: skill.revision,
        digest: assets[0]!.digest,
      }),
    ).toMatchObject({ satisfied: true });
    expect(
      await recheck(coordinator, {
        kind: "mcp",
        id: mcp.id,
        version: mcp.version,
        digest: pinnedMcpDefinitionDigest(storedMcp),
      }),
    ).toMatchObject({ satisfied: true });

    db.prepare("UPDATE library_mcp_definitions SET version = '2.2.0' WHERE id = ?").run(mcp.id);
    expect(
      await recheck(coordinator, {
        kind: "mcp",
        id: mcp.id,
        version: mcp.version,
        digest: pinnedMcpDefinitionDigest(storedMcp),
      }),
    ).toMatchObject({ satisfied: false });
    db.close();
  });

  test("proves credential metadata and broker availability without reading or returning secrets", async () => {
    const { db, coordinator } = fixture();
    const binding = {
      id: "binding-1",
      integrationInstanceId: "github-primary",
      requirementId: "github-token",
      authorizationProfileId: "github-repository-read",
      hostId: "host-1",
      capabilities: ["pull_request.read"],
      scopes: ["repo:read", "pull_request:read"],
    };
    const secretRef = "vault:v1:do-not-return-this-reference";
    db.prepare(
      `INSERT INTO credential_broker_entries
       (secret_ref, state, binding_id, created_at, updated_at)
       VALUES (?, 'active', ?, ?, ?)`,
    ).run(secretRef, binding.id, AT, AT);
    db.prepare(
      `INSERT INTO integration_authorization_bindings (
         id, integration_instance_id, requirement_id, authorization_profile_id,
         host_id, state, capabilities_json, scopes_json, subject_json,
         secret_ref, issued_at, expires_at, last_verified_at, last_refresh_at,
         reauthentication_reason, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, '{}', ?, ?, NULL, ?, NULL, NULL, ?, ?)`,
    ).run(
      binding.id,
      binding.integrationInstanceId,
      binding.requirementId,
      binding.authorizationProfileId,
      binding.hostId,
      JSON.stringify(binding.capabilities),
      JSON.stringify(binding.scopes),
      secretRef,
      AT,
      AT,
      AT,
      AT,
    );
    const dependency = {
      kind: "credential" as const,
      id: binding.id,
      digest: workflowCredentialBindingDigest(binding),
      scopes: [...binding.scopes].reverse(),
    };
    const checked = await recheck(coordinator, dependency);
    expect(checked).toMatchObject({
      satisfied: true,
      receipt: {
        kind: "dependency_recheck",
        source: "workflow-dependency-catalog",
        reference: `credential:${binding.id}`,
        observedAt: AT,
      },
    });
    expect(checked.receipt.digest).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify(checked)).not.toContain(secretRef);

    db.prepare("UPDATE credential_broker_entries SET state = 'cleanup_pending'").run();
    expect(await recheck(coordinator, dependency)).toMatchObject({ satisfied: false });
    expect(
      await recheck(coordinator, { ...dependency, scopes: ["pull_request:read"] }),
    ).toMatchObject({ satisfied: false });
    db.close();
  });

  test("binds receipts to the command idempotency key and fails closed on catalog errors", async () => {
    const { db, coordinator } = fixture();
    const dependency = {
      kind: "capability" as const,
      id: "workspace.execute",
      version: "1",
      digest: "f".repeat(64),
    };
    const first = await recheck(coordinator, dependency, "command-a");
    const second = await recheck(coordinator, dependency, "command-b");
    expect(first.satisfied).toBe(false);
    expect(second.satisfied).toBe(false);
    expect(first.receipt.digest).not.toBe(second.receipt.digest);
    db.close();
  });
});
