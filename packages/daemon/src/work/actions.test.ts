import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import type {
  CanvasNodeRecord,
  ContextCapabilityGrantRecord,
  FollowUpResponse,
  StartSessionRequest,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createIntegrationCatalog } from "../integrations/catalog";
import type { createContextCapabilityGrants } from "../integrations/capability-grants";
import { createContextWorkActions } from "./actions";

const AT = "2026-07-18T14:00:00.000Z";

function harness() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.prepare(
    `INSERT INTO filesystem_contexts (
      id, host_id, path, type, label, managed_by, created_at, last_used_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "context-1",
    "host-1",
    "/tmp/agent-canvas-work-test",
    "controlled_workspace",
    "Work test context",
    "agent-canvas",
    AT,
    AT,
  );
  let sequence = 0;
  const sessionRequests: StartSessionRequest[] = [];
  const followUps: string[] = [];
  const revoked: string[] = [];
  const stopped: string[] = [];
  const promoted: string[] = [];
  const selectedPackages: string[] = [];
  let agentGrants: ContextCapabilityGrantRecord[] = [];
  let runtimeConfigSha256 = "a".repeat(64);
  let runtimeModel: string | undefined = "gpt-test";
  const catalog = createIntegrationCatalog({
    db,
    hostId: "host-1",
    now: () => AT,
    assertLocalWritable: () => undefined,
    inspectMcpBridge: (command) => ({
      command,
      executablePath: "/opt/agent-canvas-daemon",
      sha256: "9".repeat(64),
      version: "test",
    }),
  });
  const actions = createContextWorkActions({
    db,
    hostId: "host-1",
    catalog,
    grants: {
      list: (sessionId?: string) =>
        sessionId ? agentGrants.filter((grant) => grant.sessionId === sessionId) : agentGrants,
      revokeSession: (id: string) => revoked.push(id),
    } as unknown as ReturnType<typeof createContextCapabilityGrants>,
    createSession: async (request) => {
      sessionRequests.push(request);
      sequence += 1;
      const session = {
        id: `session-${sequence}`,
        hostId: "host-1",
        contextId: "context-1",
        runtimeAdapter: request.runtimeAdapter,
        status: "starting" as const,
        title: request.title ?? "Work",
        prompt: request.prompt,
        contextMode: request.contextMode,
        contextPackageId: request.contextPackageId,
        createdAt: AT,
        updatedAt: AT,
      };
      db.prepare(
        `INSERT INTO sessions (
          id, host_id, context_id, runtime_adapter, status, title, prompt,
          context_mode, context_package_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        session.id,
        session.hostId,
        session.contextId,
        session.runtimeAdapter,
        session.status,
        session.title,
        session.prompt,
        session.contextMode ?? null,
        session.contextPackageId ?? null,
        session.createdAt,
        session.updatedAt,
      );
      return {
        session,
        node: { id: `node-${sequence}` } as CanvasNodeRecord,
      };
    },
    stopSession: async (sessionId) => {
      stopped.push(sessionId);
    },
    assertLocalWritable: () => undefined,
    promoteOutputCapture: async (output) => {
      promoted.push(output.id);
      return { item: { id: `source-${output.id}` } };
    },
    buildCurrentContextPackage: () => {
      const id = `selected-package-${selectedPackages.length + 1}`;
      selectedPackages.push(id);
      db.prepare(
        `INSERT INTO context_packages (id, scope_json, objective, package_json, token_estimate, created_at)
         VALUES (?, '{}', ?, '{}', 1, ?)`,
      ).run(id, id, AT);
      return id;
    },
    resolveRuntimeSnapshot: (sessionId) => ({
      sessionId,
      providerInstanceId: "codex-cli",
      providerKind: "codex-cli",
      transport: "codex-app-server",
      providerConfigSha256: runtimeConfigSha256,
      configuredModel: runtimeModel,
      providerUpdatedAt: AT,
    }),
    addFollowUp: async (sessionId, text) => {
      followUps.push(text);
      return {
        session: { id: sessionId },
        event: { id: `event-${followUps.length}` },
      } as FollowUpResponse;
    },
    now: () => AT,
  });
  return {
    db,
    actions,
    sessionRequests,
    followUps,
    revoked,
    stopped,
    promoted,
    selectedPackages,
    catalog,
    setRuntimeConfigSha256: (value: string) => {
      runtimeConfigSha256 = value;
    },
    setRuntimeModel: (value: string | undefined) => {
      runtimeModel = value;
    },
    setAgentGrants: (value: ContextCapabilityGrantRecord[]) => {
      agentGrants = value;
    },
  };
}

describe("context-enabled work", () => {
  test("runs reusable work without reducing outputs to reports", async () => {
    const { db, actions, sessionRequests, followUps, revoked, stopped } = harness();
    const template = actions.createTemplate({
      title: "Investigate and decide",
      objective: "Use the selected evidence to make a decision",
      prompt: "Review the evidence and explain the decision.",
      runtimeAdapter: "codex-cli",
      providerInstanceId: "codex-cli",
      contextMode: "pinned",
      liveCapabilities: [],
    });
    expect(template.providerInstanceId).toBe("codex-cli");
    expect(template).toMatchObject({
      runtimeHostId: "host-1",
      filesystemContextId: "context-1",
    });
    expect(actions.listTemplates()[0].providerInstanceId).toBe("codex-cli");
    const started = await actions.start({ templateId: template.id });
    expect(started.run.status).toBe("running");
    expect(sessionRequests[0]).toMatchObject({
      hostId: "host-1",
      contextId: "context-1",
      contextMode: "pinned",
      providerInstanceId: "codex-cli",
    });
    expect(started.run.runtimeSnapshot).toHaveLength(1);

    const decision = actions.recordOutput(started.run.id, {
      sessionId: started.session.id,
      kind: "conversation_decision",
      title: "Decision",
      contentRef: "canvas://objects/decision-1",
      contentSha256: "a".repeat(64),
      metadata: { participants: 2 },
    });
    const visualization = actions.recordOutput(started.run.id, {
      sessionId: started.session.id,
      kind: "visualization",
      title: "Decision map",
      contentRef: "canvas://objects/map-1",
      contentSha256: "b".repeat(64),
      metadata: { format: "canvas" },
    });
    expect(actions.getRun(started.run.id)?.outputIds).toEqual([decision.id, visualization.id]);

    const continued = await actions.continueRun(started.run.id, {
      text: "Check the unresolved risk.",
    });
    expect(continued.continuation.textSha256).toHaveLength(64);
    expect(followUps).toEqual(["Check the unresolved risk."]);
    expect(
      JSON.stringify(db.prepare("SELECT * FROM context_work_continuations").get()),
    ).not.toContain("unresolved risk");

    expect((await actions.setStatus(started.run.id, "completed")).completedAt).toBe(AT);
    expect(revoked).toEqual([started.session.id]);
    expect(stopped).toEqual([started.session.id]);
  });

  test("distinguishes rerun current selection from exact reproduction", async () => {
    const { db, actions, sessionRequests } = harness();
    db.prepare(
      `INSERT INTO context_packages (id, scope_json, objective, package_json, token_estimate, created_at)
       VALUES ('package-original', '{}', 'Original', '{}', 1, ?)`,
    ).run(AT);
    db.prepare(
      `INSERT INTO context_packages (id, scope_json, objective, package_json, token_estimate, created_at)
       VALUES ('package-current', '{}', 'Current', '{}', 1, ?)`,
    ).run(AT);
    const original = await actions.start({
      objective: "Compare evidence",
      prompt: "Compare it.",
      runtimeAdapter: "codex-cli",
      contextMode: "pinned",
      contextPackageId: "package-original",
    });
    const rerun = await actions.rerun(original.run.id, {
      contextPackageId: "package-current",
    });
    const reproduction = await actions.reproduce(original.run.id);

    expect(rerun.run.form).toBe("template_rerun");
    expect(rerun.run.contextPackageId).toBe("package-current");
    expect(reproduction.run.form).toBe("exact_reproduction");
    expect(reproduction.run.reproductionOfRunId).toBe(original.run.id);
    expect(reproduction.run.contextPackageId).toBe("package-original");
    expect(sessionRequests.map((request) => request.contextPackageId)).toEqual([
      "package-original",
      "package-current",
      "package-original",
    ]);

    db.prepare("DELETE FROM context_packages WHERE id = 'package-original'").run();
    await expect(actions.reproduce(original.run.id)).rejects.toThrow(
      "Original pinned context package is unavailable",
    );
  });

  test("resolves current template selection on rerun while reproduction keeps the original package", async () => {
    const { actions, selectedPackages, sessionRequests } = harness();
    const template = actions.createTemplate({
      title: "Current source review",
      objective: "Review the current source",
      prompt: "Review it.",
      runtimeAdapter: "codex-cli",
      contextMode: "pinned",
      contextSelection: { selectedObjectIds: ["source-object-1"] },
      liveCapabilities: [],
    });
    const original = await actions.start({ templateId: template.id });
    const rerun = await actions.rerun(original.run.id);
    const reproduced = await actions.reproduce(original.run.id);

    expect(selectedPackages).toEqual(["selected-package-1", "selected-package-2"]);
    expect(original.run.contextPackageId).toBe("selected-package-1");
    expect(rerun.run.contextPackageId).toBe("selected-package-2");
    expect(reproduced.run.contextPackageId).toBe("selected-package-1");
    expect(sessionRequests.map((request) => request.contextPackageId)).toEqual([
      "selected-package-1",
      "selected-package-2",
      "selected-package-1",
    ]);
  });

  test("accepts an explicit whole-canvas selector without a seed object", async () => {
    const { actions } = harness();
    const template = actions.createTemplate({
      title: "Whole canvas review",
      objective: "Review the current canvas",
      prompt: "Review it.",
      runtimeAdapter: "codex-cli",
      contextMode: "pinned",
      contextSelection: {
        selectedObjectIds: [],
        canvasId: "canvas-1",
        scopeKind: "whole_canvas",
      },
      liveCapabilities: [],
    });

    expect((await actions.start({ templateId: template.id })).run.contextPackageId).toBe(
      "selected-package-1",
    );
  });

  test("fails exact reproduction when recorded integration route provenance is unavailable", async () => {
    const { db, actions } = harness();
    const original = await actions.start({
      objective: "Route-bound work",
      prompt: "Run it.",
      runtimeAdapter: "codex-cli",
      contextMode: "pinned",
    });
    db.prepare("UPDATE context_work_runs SET route_snapshot_json = ? WHERE id = ?").run(
      JSON.stringify([
        {
          integrationInstanceId: "missing-instance",
          definitionId: "postgresql",
          definitionVersion: 1,
          instanceConfigSha256: "a".repeat(64),
          setupPlanId: "missing-plan",
          routeId: "mcp-postgresql",
          routeKind: "mcp",
          capabilityProfileIds: ["read-query"],
        },
      ]),
      original.run.id,
    );
    await expect(actions.reproduce(original.run.id)).rejects.toThrow("integration changed");
  });

  test("fails exact reproduction of legacy work without complete runtime provenance", async () => {
    const { actions, db } = harness();
    const original = await actions.start({
      objective: "Legacy work",
      prompt: "Run it.",
      runtimeAdapter: "codex-cli",
      contextMode: "pinned",
    });
    db.prepare("UPDATE context_work_runs SET runtime_snapshot_json = '[]' WHERE id = ?").run(
      original.run.id,
    );

    await expect(actions.reproduce(original.run.id)).rejects.toThrow(
      "runtime provenance is incomplete",
    );
  });

  test("fails exact reproduction when the recorded runtime provider configuration drifts", async () => {
    const { actions, setRuntimeConfigSha256 } = harness();
    const original = await actions.start({
      objective: "Runtime-bound work",
      prompt: "Run it.",
      runtimeAdapter: "codex-cli",
      providerInstanceId: "codex-cli",
      contextMode: "pinned",
    });
    setRuntimeConfigSha256("b".repeat(64));

    await expect(actions.reproduce(original.run.id)).rejects.toThrow("runtime changed");
  });

  test("derives affected-work diagnostics without mutating the recorded run", async () => {
    const { actions, db, setRuntimeConfigSha256 } = harness();
    db.prepare(
      `INSERT INTO context_packages (id, scope_json, objective, package_json, token_estimate, created_at)
       VALUES ('health-package', '{}', 'Health', '{}', 1, ?)`,
    ).run(AT);
    const original = await actions.start({
      objective: "Diagnose dependencies",
      prompt: "Run it.",
      runtimeAdapter: "codex-cli",
      contextMode: "pinned",
      contextPackageId: "health-package",
    });
    expect(actions.getDependencyHealth(original.run.id)).toMatchObject({
      state: "ready",
      issues: [],
    });

    db.prepare("DELETE FROM context_packages WHERE id = 'health-package'").run();
    setRuntimeConfigSha256("b".repeat(64));
    const affected = actions.getDependencyHealth(original.run.id);
    expect(affected.state).toBe("attention");
    expect(affected.issues.map((issue) => issue.code)).toEqual([
      "context_package_unavailable",
      "runtime_changed",
    ]);
    expect(actions.getRun(original.run.id)?.status).toBe("running");
  });

  test("marks active work blocked when its session capability is gone", async () => {
    const { actions, db } = harness();
    const original = await actions.start({
      objective: "Read current evidence",
      prompt: "Run it.",
      runtimeAdapter: "codex-cli",
      contextMode: "live",
      liveCapabilities: [{ integrationInstanceId: "source-1", capabilityProfileIds: ["read"] }],
    });
    db.prepare("UPDATE context_work_runs SET capability_grant_ids_json = ? WHERE id = ?").run(
      JSON.stringify(["missing-grant"]),
      original.run.id,
    );

    expect(actions.getDependencyHealth(original.run.id)).toMatchObject({
      state: "blocked",
      issues: expect.arrayContaining([
        expect.objectContaining({ code: "capability_grant_unavailable" }),
      ]),
    });
  });

  test("refuses to call a changing provider default an exact reproduction", async () => {
    const { actions, setRuntimeModel } = harness();
    setRuntimeModel(undefined);
    const original = await actions.start({
      objective: "Model-bound work",
      prompt: "Run it.",
      runtimeAdapter: "codex-cli",
      contextMode: "pinned",
    });

    expect(actions.getDependencyHealth(original.run.id).issues).toEqual([
      expect.objectContaining({ code: "runtime_not_pinned" }),
    ]);

    await expect(actions.reproduce(original.run.id)).rejects.toThrow(
      "original model was not pinned",
    );
  });

  test("fails exact reproduction when the original route authorization is no longer active", async () => {
    const { db, actions, catalog } = harness();
    const plan = catalog.proposeSetup({
      objective: "Read route-bound evidence",
      definitionId: "postgresql",
      instanceLabel: "Reports",
      routeId: "mcp-postgresql",
      capabilityProfileIds: ["read-query"],
      config: { host: "db.internal", database: "reports" },
      requestSurface: "agent_mcp_api",
    });
    const instance = catalog.createInstance({
      definitionId: "postgresql",
      label: "Reports",
      config: plan.config,
    });
    const original = await actions.start({
      objective: "Route-bound work",
      prompt: "Run it.",
      runtimeAdapter: "codex-cli",
      contextMode: "pinned",
    });
    db.prepare("UPDATE context_work_runs SET route_snapshot_json = ? WHERE id = ?").run(
      JSON.stringify([
        {
          integrationInstanceId: instance.id,
          definitionId: instance.definitionId,
          definitionVersion: instance.definitionVersion,
          instanceConfigSha256: canonicalHash(instance.config),
          setupPlanId: plan.id,
          routeId: plan.routeId,
          routeKind: plan.routeKind,
          routeInventorySha256: plan.routeInventory?.sha256,
          routeInventoryVersion: plan.routeInventory?.version,
          capabilityProfileIds: ["read-query"],
        },
      ]),
      original.run.id,
    );
    await expect(actions.reproduce(original.run.id)).rejects.toThrow(
      "original authorization is unavailable",
    );
  });

  test("rejects secret-like work metadata and incoherent hybrid templates", () => {
    const { actions } = harness();
    expect(() =>
      actions.createTemplate({
        title: "Bad hybrid",
        objective: "Bad",
        prompt: "Bad",
        runtimeAdapter: "claude-code",
        contextMode: "hybrid",
        liveCapabilities: [],
      }),
    ).toThrow("Hybrid context");
    expect(() =>
      actions.createTemplate({
        title: "Malformed live policy",
        objective: "Bad",
        prompt: "Bad",
        runtimeAdapter: "codex-cli",
        contextMode: "live",
        liveCapabilities: {} as never,
      }),
    ).toThrow("must be an array");
  });

  test("continues in-place with unchanged context and creates lineage for context changes", async () => {
    const { db, actions, sessionRequests, followUps, revoked, stopped } = harness();
    for (const id of ["package-original", "package-next"]) {
      db.prepare(
        `INSERT INTO context_packages (id, scope_json, objective, package_json, token_estimate, created_at)
         VALUES (?, '{}', ?, '{}', 1, ?)`,
      ).run(id, id, AT);
    }
    const started = await actions.start({
      objective: "Evolving investigation",
      prompt: "Start the investigation.",
      runtimeAdapter: "codex-cli",
      contextMode: "pinned",
      contextPackageId: "package-original",
    });
    await actions.continueRun(started.run.id, { text: "Keep going." });
    const changed = await actions.continueRun(started.run.id, {
      text: "Use the refreshed package.",
      contextPackageId: "package-next",
    });

    expect(followUps).toEqual(["Keep going."]);
    expect(sessionRequests).toHaveLength(2);
    expect(sessionRequests[1]).toMatchObject({
      prompt: "Use the refreshed package.",
      contextPackageId: "package-next",
    });
    expect(changed.continuation).toMatchObject({
      sessionId: "session-2",
      previousContextPackageId: "package-original",
      nextContextPackageId: "package-next",
    });
    expect(actions.getRun(started.run.id)).toMatchObject({
      status: "running",
      contextPackageId: "package-next",
      sessionIds: ["session-1", "session-2"],
    });
    expect(revoked).toEqual(["session-1"]);
    expect(stopped).toEqual(["session-1"]);

    actions.updateForSession("session-1", "finished");
    expect(actions.getRun(started.run.id)?.status).toBe("running");
    actions.updateForSession("session-2", "finished");
    expect(actions.getRun(started.run.id)?.status).toBe("completed");
  });

  test("promotes only verified managed output references into reusable source lineage", async () => {
    const { actions, promoted } = harness();
    const started = await actions.start({
      objective: "Create reusable evidence",
      prompt: "Create it.",
      runtimeAdapter: "codex-cli",
      contextMode: "pinned",
    });
    const hash = "e".repeat(64);
    const managed = actions.recordOutput(started.run.id, {
      sessionId: started.session.id,
      kind: "dataset_snapshot",
      title: "Reusable snapshot",
      contentRef: `agent-canvas://blobs/${hash}`,
      contentSha256: hash,
      metadata: {},
    });
    expect(
      await actions.promoteOutput(started.run.id, managed.id, { sensitivity: "confidential" }),
    ).toMatchObject({ promotedSourceItemId: `source-${managed.id}` });
    await actions.promoteOutput(started.run.id, managed.id, {});
    expect(promoted).toEqual([managed.id]);

    const external = actions.recordOutput(started.run.id, {
      sessionId: started.session.id,
      kind: "file_artifact",
      title: "Unmanaged file",
      contentRef: "file:///tmp/unmanaged.txt",
      contentSha256: "f".repeat(64),
      metadata: {},
    });
    await expect(actions.promoteOutput(started.run.id, external.id, {})).rejects.toThrow(
      "Only verified Agent Canvas managed blobs",
    );
  });

  test("owns lineage attribution and rejects malformed output JSON at the action boundary", async () => {
    const { actions } = harness();
    const started = await actions.start({
      objective: "Server-owned provenance",
      prompt: "Run.",
      runtimeAdapter: "codex-cli",
      contextMode: "pinned",
      form: "exact_reproduction",
      parentRunId: "invented-parent",
    } as never);
    expect(started.run).toMatchObject({
      form: "one_off",
      createdBy: "local-api",
    });
    expect(started.run.parentRunId).toBeUndefined();
    expect(() =>
      actions.recordOutput(started.run.id, {
        kind: "plan",
        title: "Bad metadata",
        contentRef: "canvas://objects/bad",
        contentSha256: "a".repeat(64),
        metadata: undefined,
      } as never),
    ).toThrow("metadata must be a JSON object");
  });

  test("bounds agent work orchestration to runs the caller created or participates in", async () => {
    const { actions, db } = harness();
    const owned = await actions.start({
      objective: "Owned work",
      prompt: "Run it.",
      runtimeAdapter: "codex-cli",
      contextMode: "pinned",
    });
    expect(actions.listRunsForAgent(owned.session.id).map((run) => run.id)).toEqual([owned.run.id]);
    expect(actions.getRunForAgent(owned.session.id, owned.run.id).id).toBe(owned.run.id);
    expect(() => actions.getRunForAgent("other-session", owned.run.id)).toThrow("not allowed");
    await expect(actions.rerunAsAgent("other-session", owned.run.id)).rejects.toThrow(
      "created this child work",
    );

    await expect(
      actions.continueRunAsAgent(owned.session.id, owned.run.id, { text: "Continue it." }),
    ).rejects.toThrow("created this child work");

    const delegated = await actions.startAsAgent(owned.session.id, {
      objective: "Delegated work",
      prompt: "Run it.",
      runtimeAdapter: "codex-cli",
      contextMode: "pinned",
    });
    await actions.continueRunAsAgent(owned.session.id, delegated.run.id, {
      text: "Continue delegated work.",
    });
    expect(
      db
        .prepare("SELECT created_by FROM context_work_continuations WHERE run_id = ?")
        .get(delegated.run.id),
    ).toEqual({ created_by: `agent-session:${owned.session.id}` });

    expect(delegated.run.createdBy).toBe(`agent-session:${owned.session.id}`);
    expect(actions.listRunsForAgent(owned.session.id).map((run) => run.id)).toContain(
      delegated.run.id,
    );
    const agentOutput = actions.recordOutputAsAgent(owned.session.id, delegated.run.id, {
      sessionId: delegated.session.id,
      kind: "report",
      title: "Delegated report",
      contentRef: `agent-canvas://blobs/${"a".repeat(64)}`,
      contentSha256: "a".repeat(64),
      metadata: { generatedBy: "delegated-agent" },
    });
    expect(actions.listOutputsForAgent(owned.session.id, delegated.run.id)).toEqual([agentOutput]);
    expect(
      await actions.promoteOutputAsAgent(owned.session.id, delegated.run.id, agentOutput.id, {
        sensitivity: "internal",
      }),
    ).toMatchObject({ promotedSourceItemId: `source-${agentOutput.id}` });
    expect(() =>
      actions.recordOutputAsAgent("other-session", delegated.run.id, {
        kind: "report",
        title: "Forged report",
        contentRef: `agent-canvas://blobs/${"b".repeat(64)}`,
        contentSha256: "b".repeat(64),
        metadata: {},
      }),
    ).toThrow("created this child work");
  });

  test("caps active child work delegated by one agent session", async () => {
    const { actions } = harness();
    const parent = await actions.start({
      objective: "Delegation parent",
      prompt: "Delegate bounded work.",
      runtimeAdapter: "codex-cli",
      contextMode: "pinned",
    });
    for (let index = 0; index < 8; index += 1) {
      await actions.startAsAgent(parent.session.id, {
        objective: `Delegated work ${index}`,
        prompt: "Run it.",
        runtimeAdapter: "codex-cli",
        contextMode: "pinned",
      });
    }

    await expect(
      actions.startAsAgent(parent.session.id, {
        objective: "One too many",
        prompt: "Run it.",
        runtimeAdapter: "codex-cli",
        contextMode: "pinned",
      }),
    ).rejects.toThrow("at most 8 active child work runs");
  });

  test("prevents agent child work from broadening its caller's context authority", async () => {
    const { actions } = harness();
    const parent = await actions.start({
      objective: "Authority parent",
      prompt: "Delegate safely.",
      runtimeAdapter: "codex-cli",
      contextMode: "pinned",
    });
    const base = {
      objective: "Unsafe child",
      prompt: "Try to broaden context.",
      runtimeAdapter: "codex-cli" as const,
      contextMode: "pinned" as const,
    };

    await expect(
      actions.startAsAgent(parent.session.id, { ...base, templateId: "global-template" }),
    ).rejects.toThrow("global work template");
    await expect(
      actions.startAsAgent(parent.session.id, {
        ...base,
        contextSelection: {
          selectedObjectIds: [],
          canvasId: "canvas-1",
          scopeKind: "whole_canvas",
        },
      }),
    ).rejects.toThrow("cannot expand context");
    await expect(
      actions.startAsAgent(parent.session.id, { ...base, contextPackageId: "foreign-package" }),
    ).rejects.toThrow("caller session's context package");
    await expect(
      actions.startAsAgent(parent.session.id, { ...base, runtimeHostId: "foreign-host" }),
    ).rejects.toThrow("caller session's host");
    await expect(
      actions.startAsAgent(parent.session.id, {
        ...base,
        filesystemContextId: "foreign-context",
      }),
    ).rejects.toThrow("caller session's filesystem context");
    await expect(
      actions.startAsAgent(parent.session.id, { ...base, projectId: "foreign-project" }),
    ).rejects.toThrow("different project placement");
    await expect(
      actions.startAsAgent(parent.session.id, {
        ...base,
        contextMode: "live",
        liveCapabilities: [
          {
            integrationInstanceId: "foreign-integration",
            capabilityProfileIds: ["read"],
          },
        ],
      }),
    ).rejects.toThrow("subset of the caller session's active grant");

    const child = await actions.startAsAgent(parent.session.id, base);
    await expect(
      actions.continueRunAsAgent(parent.session.id, child.run.id, {
        text: "Expand it.",
        contextPackageId: "foreign-package",
      }),
    ).rejects.toThrow("caller session's context package");
    await expect(
      actions.rerunAsAgent(parent.session.id, child.run.id, {
        contextSelection: {
          selectedObjectIds: [],
          canvasId: "canvas-1",
          scopeKind: "whole_canvas",
        },
      }),
    ).rejects.toThrow("cannot expand context");
  });

  test("narrows delegated live context to the caller grant and its remaining lifetime", async () => {
    const { actions, sessionRequests, setAgentGrants } = harness();
    const parent = await actions.start({
      objective: "Live authority parent",
      prompt: "Delegate a subset.",
      runtimeAdapter: "codex-cli",
      contextMode: "pinned",
    });
    setAgentGrants([
      {
        id: "grant-1",
        sessionId: parent.session.id,
        hostId: "host-1",
        integrationInstanceId: "postgres-live",
        setupPlanId: "plan-1",
        routeKind: "mcp",
        capabilityProfileIds: ["read-rows", "discover-schema"],
        operations: ["discover", "read"],
        resourceScope: { database: "analytics" },
        contextMode: "live",
        state: "active",
        expiresAt: "2026-07-18T14:05:00.000Z",
        createdAt: AT,
      },
    ]);

    await actions.startAsAgent(parent.session.id, {
      objective: "Live child",
      prompt: "Read rows.",
      runtimeAdapter: "codex-cli",
      contextMode: "live",
      liveCapabilities: [
        {
          integrationInstanceId: "postgres-live",
          capabilityProfileIds: ["read-rows"],
          operations: ["read"],
        },
      ],
    });
    expect(sessionRequests.at(-1)?.liveCapabilities).toEqual([
      {
        integrationInstanceId: "postgres-live",
        capabilityProfileIds: ["read-rows"],
        setupPlanId: "plan-1",
        operations: ["read"],
        resourceScope: { database: "analytics" },
        ttlSeconds: 300,
      },
    ]);

    await expect(
      actions.startAsAgent(parent.session.id, {
        objective: "Broader live child",
        prompt: "Capture rows.",
        runtimeAdapter: "codex-cli",
        contextMode: "live",
        liveCapabilities: [
          {
            integrationInstanceId: "postgres-live",
            capabilityProfileIds: ["read-rows"],
            operations: ["capture"],
          },
        ],
      }),
    ).rejects.toThrow("subset of the caller session's active grant");
  });
});

function canonicalHash(value: unknown) {
  const canonical = (candidate: unknown): unknown => {
    if (Array.isArray(candidate)) return candidate.map(canonical);
    if (!candidate || typeof candidate !== "object") return candidate;
    return Object.fromEntries(
      Object.entries(candidate as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonical(child)]),
    );
  };
  return createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
}
