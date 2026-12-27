import { createHash, randomUUID } from "node:crypto";
import type {
  ContextCapabilityGrantRecord,
  ContextWorkContinuationRecord,
  ContextWorkContextSelection,
  ContextWorkDependencyHealthRecord,
  ContextWorkDependencyIssue,
  ContextWorkOutputKind,
  ContextWorkOutputRecord,
  ContextWorkRouteSnapshot,
  ContextWorkRuntimeSnapshot,
  ContextWorkRunRecord,
  ContextWorkTemplateRecord,
  ContinueContextWorkRunRequest,
  CreateContextWorkOutputRequest,
  CreateContextWorkTemplateRequest,
  FollowUpResponse,
  LiveContextCapabilityRequest,
  PromoteContextWorkOutputRequest,
  StartContextWorkRunRequest,
  StartSessionRequest,
  StartSessionResponse,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import type { createIntegrationCatalog } from "../integrations/catalog";
import type { createContextCapabilityGrants } from "../integrations/capability-grants";
import { resolveSessionContextMode } from "../sessions/local-session-start-action";

type Statement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};
type WorkDatabase = { prepare(sql: string): Statement };

const MAX_ACTIVE_AGENT_CHILD_RUNS = 8;
const TERMINAL_WORK_RUN_STATUSES = new Set(["completed", "failed", "cancelled", "archived"]);
const ACTIVE_AGENT_SESSION_STATUSES = new Set([
  "created",
  "queued",
  "starting",
  "running",
  "needs_attention",
]);

export function createContextWorkActions({
  db,
  hostId,
  catalog,
  grants,
  createSession,
  stopSession,
  addFollowUp,
  promoteOutputCapture,
  buildCurrentContextPackage,
  resolveRuntimeSnapshot,
  assertLocalWritable,
  now,
}: {
  db: WorkDatabase;
  hostId: string;
  catalog: ReturnType<typeof createIntegrationCatalog>;
  grants: ReturnType<typeof createContextCapabilityGrants>;
  createSession: (request: StartSessionRequest) => Promise<StartSessionResponse>;
  stopSession: (sessionId: string) => Promise<unknown>;
  addFollowUp: (sessionId: string, text: string) => Promise<FollowUpResponse>;
  promoteOutputCapture: (
    output: ContextWorkOutputRecord,
    request: PromoteContextWorkOutputRequest,
  ) => Promise<{ item: { id: string } }>;
  buildCurrentContextPackage: (selection: ContextWorkContextSelection, objective: string) => string;
  resolveRuntimeSnapshot: (sessionId: string) => ContextWorkRuntimeSnapshot;
  assertLocalWritable: (action: string) => void;
  now: () => string;
}) {
  function listTemplates() {
    return (
      db.prepare("SELECT * FROM context_work_templates ORDER BY updated_at DESC").all() as Record<
        string,
        unknown
      >[]
    ).map(templateFromRow);
  }

  function getTemplate(id: string) {
    const row = db.prepare("SELECT * FROM context_work_templates WHERE id = ?").get(id);
    return row ? templateFromRow(row as Record<string, unknown>) : undefined;
  }

  function createTemplate(request: CreateContextWorkTemplateRequest): ContextWorkTemplateRecord {
    assertLocalWritable("Create context-enabled work template");
    const contextMode = validateContextSelection(request);
    validateContextSelector(request.contextSelection, request.contextPackageId);
    const placement = resolveRuntimePlacement(db, hostId, request);
    const timestamp = now();
    const record: ContextWorkTemplateRecord = {
      id: randomUUID(),
      title: boundedText(request.title, "title", 160),
      objective: boundedText(request.objective, "objective", 4_000),
      prompt: boundedText(request.prompt, "prompt", 100_000),
      runtimeAdapter: request.runtimeAdapter,
      providerInstanceId: request.providerInstanceId,
      ...placement,
      contextMode,
      contextPackageId: request.contextPackageId,
      contextSelection: request.contextSelection
        ? structuredClone(request.contextSelection)
        : undefined,
      liveCapabilities: structuredClone(request.liveCapabilities ?? []),
      createdBy: "local-api",
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    assertSafeJson(record.liveCapabilities, "live capability policy");
    db.prepare(
      `INSERT INTO context_work_templates (
        id, title, objective, prompt, runtime_adapter, provider_instance_id,
        runtime_host_id, filesystem_context_id, project_id, context_mode,
        context_package_id, context_selection_json, live_capabilities_json,
        created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.id,
      record.title,
      record.objective,
      record.prompt,
      record.runtimeAdapter,
      record.providerInstanceId ?? null,
      record.runtimeHostId,
      record.filesystemContextId ?? null,
      record.projectId ?? null,
      record.contextMode,
      record.contextPackageId ?? null,
      record.contextSelection ? JSON.stringify(record.contextSelection) : null,
      JSON.stringify(record.liveCapabilities),
      record.createdBy,
      record.createdAt,
      record.updatedAt,
    );
    return record;
  }

  function listRuns() {
    return (
      db.prepare("SELECT * FROM context_work_runs ORDER BY created_at DESC").all() as Record<
        string,
        unknown
      >[]
    ).map(runFromRow);
  }

  function getRun(id: string) {
    const row = db.prepare("SELECT * FROM context_work_runs WHERE id = ?").get(id);
    return row ? runFromRow(row as Record<string, unknown>) : undefined;
  }

  function listRunsForAgent(sessionId: string) {
    return listRuns().filter((run) => agentCanAccessRun(run, sessionId));
  }

  function getRunForAgent(sessionId: string, runId: string) {
    const run = requireRun(runId);
    assertAgentRunAccess(run, sessionId);
    return run;
  }

  function listDependencyHealth(): ContextWorkDependencyHealthRecord[] {
    return listRuns().map(dependencyHealth);
  }

  function getDependencyHealth(id: string): ContextWorkDependencyHealthRecord {
    return dependencyHealth(requireRun(id));
  }

  function dependencyHealth(run: ContextWorkRunRecord): ContextWorkDependencyHealthRecord {
    const checkedAt = now();
    const issues: ContextWorkDependencyIssue[] = [];
    const activeRun = !["completed", "failed", "cancelled", "archived"].includes(run.status);
    const add = (issue: ContextWorkDependencyIssue) => {
      if (
        !issues.some(
          (candidate) =>
            candidate.code === issue.code &&
            candidate.integrationInstanceId === issue.integrationInstanceId &&
            candidate.sessionId === issue.sessionId,
        )
      ) {
        issues.push(issue);
      }
    };

    if (
      run.contextPackageId &&
      !db.prepare("SELECT 1 FROM context_packages WHERE id = ?").get(run.contextPackageId)
    ) {
      add({
        code: "context_package_unavailable",
        message: "The pinned context package is no longer available on this host.",
        impacts: ["rerun", "exact_reproduction"],
      });
    }

    for (const capability of run.liveCapabilities) {
      const snapshots = run.routeSnapshot.filter(
        (candidate) => candidate.integrationInstanceId === capability.integrationInstanceId,
      );
      if (!snapshots.length) {
        add({
          code: "route_provenance_incomplete",
          message: "The live source route was not captured for this work run.",
          impacts: ["rerun", "exact_reproduction"],
          integrationInstanceId: capability.integrationInstanceId,
        });
      }
    }

    for (const snapshot of run.routeSnapshot) {
      const instance = catalog.getInstance(snapshot.integrationInstanceId);
      const definition = instance ? catalog.getDefinition(instance.definitionId) : undefined;
      if (!instance || instance.status !== "configured" || !definition) {
        add({
          code: "integration_unavailable",
          message: "A live source used by this work is unavailable or disabled.",
          impacts: ["live_context", "rerun", "exact_reproduction"],
          integrationInstanceId: snapshot.integrationInstanceId,
          setupPlanId: snapshot.setupPlanId,
        });
        continue;
      }
      if (
        definition.id !== snapshot.definitionId ||
        definition.version !== snapshot.definitionVersion ||
        hashCanonical(instance.config) !== snapshot.instanceConfigSha256
      ) {
        add({
          code: "integration_changed",
          message: "A live source definition or configuration changed after this work ran.",
          impacts: ["rerun", "exact_reproduction"],
          integrationInstanceId: snapshot.integrationInstanceId,
          setupPlanId: snapshot.setupPlanId,
        });
      }
      const plan = catalog.getSetupPlan(snapshot.setupPlanId);
      if (
        !plan ||
        plan.definitionId !== snapshot.definitionId ||
        plan.definitionVersion !== snapshot.definitionVersion ||
        plan.hostId !== instance.hostId ||
        hashCanonical(plan.config) !== snapshot.instanceConfigSha256 ||
        plan.routeId !== snapshot.routeId ||
        plan.routeKind !== snapshot.routeKind ||
        plan.routeInventory?.sha256 !== snapshot.routeInventorySha256 ||
        plan.routeInventory?.version !== snapshot.routeInventoryVersion
      ) {
        add({
          code: "route_changed",
          message: "The selected access route or its executable inventory changed.",
          impacts: ["rerun", "exact_reproduction"],
          integrationInstanceId: snapshot.integrationInstanceId,
          setupPlanId: snapshot.setupPlanId,
        });
      }
      if (
        !plan ||
        !hasRequiredAuthorization(
          db,
          snapshot.integrationInstanceId,
          snapshot.setupPlanId,
          plan.authorizationProfileIds,
        )
      ) {
        add({
          code: "authorization_unavailable",
          message: "A live source authorization needs to be restored or reauthenticated.",
          impacts: ["rerun", "exact_reproduction"],
          integrationInstanceId: snapshot.integrationInstanceId,
          setupPlanId: snapshot.setupPlanId,
        });
      }
    }

    if (activeRun) {
      if (run.liveCapabilities.length && !run.capabilityGrantIds.length) {
        add({
          code: "capability_grant_unavailable",
          message: "No session-scoped live-context grant was captured for this work.",
          impacts: ["live_context", "continuation"],
        });
      }
      for (const grantId of run.capabilityGrantIds) {
        const grant = db
          .prepare("SELECT state, expires_at FROM context_capability_grants WHERE id = ?")
          .get(grantId) as Record<string, unknown> | undefined;
        const expiry = grant ? Date.parse(String(grant.expires_at)) : Number.NaN;
        if (
          !grant ||
          grant.state !== "active" ||
          !Number.isFinite(expiry) ||
          expiry <= Date.parse(checkedAt)
        ) {
          add({
            code: "capability_grant_unavailable",
            message: "A session-scoped live-context grant is unavailable or expired.",
            impacts: ["live_context", "continuation"],
          });
        }
      }
    }

    if (!run.sessionIds.length || run.runtimeSnapshot.length !== run.sessionIds.length) {
      add({
        code: "runtime_provenance_incomplete",
        message: "The provider runtime provenance for this work is incomplete.",
        impacts: ["exact_reproduction"],
      });
    }
    for (const snapshot of run.runtimeSnapshot) {
      if (!snapshot.configuredModel || snapshot.configuredModel === "default") {
        add({
          code: "runtime_not_pinned",
          message: "The original provider model was not pinned to an exact value.",
          impacts: ["exact_reproduction"],
          sessionId: snapshot.sessionId,
        });
      }
      let current: ContextWorkRuntimeSnapshot | undefined;
      try {
        current = resolveRuntimeSnapshot(snapshot.sessionId);
      } catch {
        current = undefined;
      }
      if (
        !current ||
        current.providerInstanceId !== snapshot.providerInstanceId ||
        current.providerKind !== snapshot.providerKind ||
        current.transport !== snapshot.transport ||
        current.providerConfigSha256 !== snapshot.providerConfigSha256 ||
        current.configuredModel !== snapshot.configuredModel ||
        current.reportedModel !== snapshot.reportedModel ||
        current.modelProvider !== snapshot.modelProvider
      ) {
        add({
          code: "runtime_changed",
          message: "The provider, transport, model, or runtime configuration changed.",
          impacts: ["exact_reproduction"],
          sessionId: snapshot.sessionId,
        });
      }
    }

    const blocked = activeRun && issues.some((issue) => issue.impacts.includes("live_context"));
    return {
      runId: run.id,
      state: blocked ? "blocked" : issues.length ? "attention" : "ready",
      issues,
      checkedAt,
    };
  }

  async function start(
    request: StartContextWorkRunRequest,
    internal: {
      reproductionOfRunId?: string;
      parentRunId?: string;
      form?: ContextWorkRunRecord["form"];
      failureDiagnostic?: string;
      createdBy?: string;
    } = {},
  ) {
    assertLocalWritable("Start context-enabled work");
    const template = request.templateId ? getTemplate(request.templateId) : undefined;
    if (request.templateId && !template) throw httpError(404, "Unknown work template.");
    validateContextSelector(request.contextSelection, request.contextPackageId);
    const selected = {
      title: template?.title,
      objective: request.objective ?? template?.objective,
      prompt: request.prompt ?? template?.prompt,
      runtimeAdapter: request.runtimeAdapter ?? template?.runtimeAdapter,
      providerInstanceId: Object.hasOwn(request, "providerInstanceId")
        ? request.providerInstanceId
        : template?.providerInstanceId,
      runtimeHostId: Object.hasOwn(request, "runtimeHostId")
        ? request.runtimeHostId
        : template?.runtimeHostId,
      filesystemContextId: Object.hasOwn(request, "filesystemContextId")
        ? request.filesystemContextId
        : template?.filesystemContextId,
      projectId: Object.hasOwn(request, "projectId") ? request.projectId : template?.projectId,
      contextMode: request.contextMode ?? template?.contextMode,
      contextPackageId: Object.hasOwn(request, "contextPackageId")
        ? request.contextPackageId
        : template?.contextPackageId,
      contextSelection: Object.hasOwn(request, "contextSelection")
        ? request.contextSelection
        : template?.contextSelection,
      liveCapabilities: Object.hasOwn(request, "liveCapabilities")
        ? (request.liveCapabilities ?? [])
        : (template?.liveCapabilities ?? []),
    };
    if (!selected.runtimeAdapter) throw httpError(400, "A work runtime adapter is required.");
    const placement = resolveRuntimePlacement(db, hostId, selected);
    const objective = boundedText(selected.objective, "objective", 4_000);
    if (selected.contextSelection) {
      selected.contextPackageId = buildCurrentContextPackage(selected.contextSelection, objective);
    }
    const contextMode = validateContextSelection({
      runtimeAdapter: selected.runtimeAdapter,
      prompt: selected.prompt ?? "",
      contextMode: selected.contextMode,
      contextPackageId: selected.contextPackageId,
      liveCapabilities: selected.liveCapabilities,
    });
    const timestamp = now();
    const run: ContextWorkRunRecord = {
      id: randomUUID(),
      templateId: template?.id,
      parentRunId: internal.parentRunId,
      reproductionOfRunId: internal.reproductionOfRunId,
      form: internal.form ?? "one_off",
      status: "planning",
      objective,
      prompt: boundedText(selected.prompt, "prompt", 100_000),
      runtimeAdapter: selected.runtimeAdapter,
      providerInstanceId: selected.providerInstanceId,
      ...placement,
      contextMode,
      contextPackageId: selected.contextPackageId,
      contextSelection: selected.contextSelection
        ? structuredClone(selected.contextSelection)
        : undefined,
      liveCapabilities: structuredClone(selected.liveCapabilities),
      capabilityGrantIds: [],
      sessionIds: [],
      routeSnapshot: [],
      runtimeSnapshot: [],
      outputIds: [],
      createdBy: internal.createdBy ?? "local-api",
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    assertSafeJson(run.liveCapabilities, "live capability policy");
    persistRun(db, run);
    let launchedSessionId: string | undefined;
    try {
      const response = await createSession({
        hostId: run.runtimeHostId,
        contextId: run.filesystemContextId,
        projectId: run.projectId,
        runtimeAdapter: run.runtimeAdapter,
        providerInstanceId: run.providerInstanceId,
        title: selected.title ?? run.objective,
        prompt: run.prompt,
        contextMode: run.contextMode,
        contextPackageId: run.contextPackageId,
        liveCapabilities: run.liveCapabilities,
      });
      launchedSessionId = response.session.id;
      if (response.session.hostId !== hostId) {
        throw new Error("Context-enabled work must launch on its owning host.");
      }
      // Project placement can resolve to a deployment at launch time. Persist the
      // concrete result so reruns and exact reproduction do not drift later.
      run.runtimeHostId = response.session.hostId;
      run.filesystemContextId = response.session.contextId;
      const issued = grants.list(response.session.id);
      const runtime = resolveRuntimeSnapshot(response.session.id);
      assertRuntimeMatches(run, runtime);
      run.providerInstanceId = runtime.providerInstanceId;
      run.sessionIds = [response.session.id];
      run.capabilityGrantIds = issued.map((grant) => grant.id);
      run.routeSnapshot = issued.map(routeSnapshot);
      run.runtimeSnapshot = [runtime];
      run.status = "running";
      run.updatedAt = now();
      persistRun(db, run);
      return { run, session: response.session, node: response.node };
    } catch {
      if (launchedSessionId) {
        grants.revokeSession(launchedSessionId);
        await stopSession(launchedSessionId).catch(() => undefined);
      }
      run.status = "failed";
      run.diagnostic = internal.failureDiagnostic ?? "The work session could not be launched.";
      run.updatedAt = now();
      persistRun(db, run);
      throw httpError(409, run.diagnostic);
    }
  }

  async function rerun(runId: string, overrides: StartContextWorkRunRequest = {}) {
    assertLocalWritable("Rerun context-enabled work");
    return rerunInternal(requireRun(runId), overrides);
  }

  async function startAsAgent(sessionId: string, request: StartContextWorkRunRequest) {
    assertAgentDelegationCapacity(sessionId);
    return start(normalizeAgentDelegatedStart(sessionId, request), {
      createdBy: agentPrincipal(sessionId),
    });
  }

  async function rerunAsAgent(
    sessionId: string,
    runId: string,
    overrides: StartContextWorkRunRequest = {},
  ) {
    const original = requireRun(runId);
    assertAgentRunMutationAccess(original, sessionId);
    assertAgentDelegationCapacity(sessionId);
    const normalized = normalizeAgentDelegatedStart(sessionId, {
      ...overrides,
      contextMode: overrides.contextMode ?? original.contextMode,
      contextPackageId: Object.hasOwn(overrides, "contextPackageId")
        ? overrides.contextPackageId
        : original.contextPackageId,
      contextSelection: Object.hasOwn(overrides, "contextSelection")
        ? overrides.contextSelection
        : original.contextSelection,
      liveCapabilities: Object.hasOwn(overrides, "liveCapabilities")
        ? overrides.liveCapabilities
        : original.liveCapabilities,
    });
    return rerunInternal(original, normalized, agentPrincipal(sessionId));
  }

  function rerunInternal(
    original: ContextWorkRunRecord,
    overrides: StartContextWorkRunRequest,
    createdBy?: string,
  ) {
    const rerunSelection = Object.hasOwn(overrides, "contextSelection")
      ? overrides.contextSelection
      : Object.hasOwn(overrides, "contextPackageId")
        ? undefined
        : original.contextSelection;
    return start(
      {
        templateId: overrides.templateId ?? original.templateId,
        objective: overrides.objective ?? original.objective,
        prompt: overrides.prompt ?? original.prompt,
        runtimeAdapter: overrides.runtimeAdapter ?? original.runtimeAdapter,
        providerInstanceId: Object.hasOwn(overrides, "providerInstanceId")
          ? overrides.providerInstanceId
          : original.providerInstanceId,
        runtimeHostId: Object.hasOwn(overrides, "runtimeHostId")
          ? overrides.runtimeHostId
          : original.runtimeHostId,
        filesystemContextId: Object.hasOwn(overrides, "filesystemContextId")
          ? overrides.filesystemContextId
          : original.filesystemContextId,
        projectId: Object.hasOwn(overrides, "projectId") ? overrides.projectId : original.projectId,
        contextMode: overrides.contextMode ?? original.contextMode,
        contextPackageId: Object.hasOwn(overrides, "contextPackageId")
          ? overrides.contextPackageId
          : rerunSelection
            ? undefined
            : original.contextPackageId,
        contextSelection: rerunSelection,
        liveCapabilities: Object.hasOwn(overrides, "liveCapabilities")
          ? (overrides.liveCapabilities ?? [])
          : original.liveCapabilities,
      },
      {
        form: "template_rerun",
        parentRunId: original.id,
        createdBy,
      },
    );
  }

  async function reproduce(runId: string) {
    assertLocalWritable("Reproduce context-enabled work");
    return reproduceInternal(requireRun(runId));
  }

  async function reproduceAsAgent(sessionId: string, runId: string) {
    const original = requireRun(runId);
    assertAgentRunMutationAccess(original, sessionId);
    assertAgentDelegationCapacity(sessionId);
    return reproduceInternal(original, agentPrincipal(sessionId));
  }

  function reproduceInternal(original: ContextWorkRunRecord, createdBy?: string) {
    assertReproducible(original);
    return start(
      {
        objective: original.objective,
        prompt: original.prompt,
        runtimeAdapter: original.runtimeAdapter,
        providerInstanceId: original.providerInstanceId,
        runtimeHostId: original.runtimeHostId,
        filesystemContextId: original.filesystemContextId,
        projectId: original.projectId,
        contextMode: original.contextMode,
        contextPackageId: original.contextPackageId,
        contextSelection: undefined,
        liveCapabilities: original.liveCapabilities.map((capability) => {
          const snapshot = original.routeSnapshot.find(
            (candidate) => candidate.integrationInstanceId === capability.integrationInstanceId,
          );
          return snapshot ? { ...capability, setupPlanId: snapshot.setupPlanId } : capability;
        }),
      },
      {
        form: "exact_reproduction",
        parentRunId: original.id,
        reproductionOfRunId: original.id,
        createdBy,
        failureDiagnostic:
          "Exact reproduction could not launch because an original dependency is unavailable.",
      },
    );
  }

  async function continueRun(
    runId: string,
    request: ContinueContextWorkRunRequest,
    createdBy = "local-api",
  ) {
    assertLocalWritable("Continue context-enabled work");
    const run = requireRun(runId);
    const sessionId = run.sessionIds.at(-1);
    if (!sessionId) throw httpError(409, "Work run has no continuation session.");
    const bounded = boundedText(request.text, "continuation", 100_000);
    const previousContextPackageId = run.contextPackageId;
    const contextChanged =
      Object.hasOwn(request, "contextMode") ||
      Object.hasOwn(request, "contextPackageId") ||
      Object.hasOwn(request, "contextSelection") ||
      Object.hasOwn(request, "liveCapabilities");
    let response: { session: StartSessionResponse["session"]; event?: FollowUpResponse["event"] };

    if (contextChanged) {
      const nextCapabilities = Object.hasOwn(request, "liveCapabilities")
        ? (request.liveCapabilities ?? [])
        : run.liveCapabilities;
      const refreshSelection = Object.hasOwn(request, "contextSelection");
      const nextContextPackageId = Object.hasOwn(request, "contextPackageId")
        ? request.contextPackageId
        : run.contextPackageId;
      const nextSelection = refreshSelection
        ? request.contextSelection
        : Object.hasOwn(request, "contextPackageId")
          ? undefined
          : run.contextSelection;
      validateContextSelector(request.contextSelection, request.contextPackageId);
      const resolvedPackageId =
        refreshSelection && nextSelection
          ? buildCurrentContextPackage(nextSelection, run.objective)
          : nextContextPackageId;
      const nextMode = validateContextSelection({
        runtimeAdapter: run.runtimeAdapter,
        prompt: bounded,
        contextMode: request.contextMode ?? run.contextMode,
        contextPackageId: resolvedPackageId,
        liveCapabilities: nextCapabilities,
      });
      const launched = await createSession({
        hostId: run.runtimeHostId,
        contextId: run.filesystemContextId,
        projectId: run.projectId,
        runtimeAdapter: run.runtimeAdapter,
        providerInstanceId: run.providerInstanceId,
        title: `${run.objective} continuation`,
        prompt: bounded,
        contextMode: nextMode,
        contextPackageId: resolvedPackageId,
        liveCapabilities: nextCapabilities,
      });
      if (launched.session.hostId !== hostId) {
        await stopSession(launched.session.id).catch(() => undefined);
        throw httpError(409, "Context-enabled work must continue on its owning host.");
      }
      let issued: ContextCapabilityGrantRecord[];
      let snapshots: ContextWorkRouteSnapshot[];
      try {
        issued = grants.list(launched.session.id);
        snapshots = issued.map(routeSnapshot);
        const runtime = resolveRuntimeSnapshot(launched.session.id);
        assertRuntimeMatches(run, runtime);
        run.runtimeSnapshot.push(runtime);
      } catch {
        grants.revokeSession(launched.session.id);
        await stopSession(launched.session.id).catch(() => undefined);
        throw httpError(409, "The continuation route/runtime provenance could not be captured.");
      }
      run.sessionIds.push(launched.session.id);
      run.capabilityGrantIds.push(...issued.map((grant) => grant.id));
      run.routeSnapshot.push(...snapshots);
      run.contextMode = nextMode;
      run.contextPackageId = resolvedPackageId;
      run.contextSelection = nextSelection ? structuredClone(nextSelection) : undefined;
      run.liveCapabilities = structuredClone(nextCapabilities);
      run.status = "running";
      run.updatedAt = now();
      persistRun(db, run);
      grants.revokeSession(sessionId);
      await stopSession(sessionId).catch(() => undefined);
      response = { session: launched.session };
    } else {
      const followed = await addFollowUp(sessionId, bounded);
      response = { session: followed.session, event: followed.event };
    }

    const record: ContextWorkContinuationRecord = {
      id: randomUUID(),
      runId: run.id,
      sessionId: response.session.id,
      textSha256: createHash("sha256").update(bounded).digest("hex"),
      previousContextPackageId,
      nextContextPackageId: contextChanged ? run.contextPackageId : undefined,
      createdBy,
      createdAt: now(),
    };
    db.prepare(
      `INSERT INTO context_work_continuations (
        id, run_id, session_id, text_sha256, previous_context_package_id,
        next_context_package_id, created_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.id,
      record.runId,
      record.sessionId,
      record.textSha256,
      record.previousContextPackageId ?? null,
      record.nextContextPackageId ?? null,
      record.createdBy,
      record.createdAt,
    );
    return { run, continuation: record, session: response.session, event: response.event };
  }

  async function continueRunAsAgent(
    sessionId: string,
    runId: string,
    request: ContinueContextWorkRunRequest,
  ) {
    const run = requireRun(runId);
    assertAgentRunMutationAccess(run, sessionId);
    const contextChanged =
      Object.hasOwn(request, "contextMode") ||
      Object.hasOwn(request, "contextPackageId") ||
      Object.hasOwn(request, "contextSelection") ||
      Object.hasOwn(request, "liveCapabilities");
    if (!contextChanged) return continueRun(runId, request, agentPrincipal(sessionId));
    const normalized = normalizeAgentDelegatedStart(sessionId, {
      contextMode: request.contextMode ?? run.contextMode,
      contextPackageId: Object.hasOwn(request, "contextPackageId")
        ? request.contextPackageId
        : run.contextPackageId,
      contextSelection: Object.hasOwn(request, "contextSelection")
        ? request.contextSelection
        : run.contextSelection,
      liveCapabilities: Object.hasOwn(request, "liveCapabilities")
        ? request.liveCapabilities
        : run.liveCapabilities,
    });
    return continueRun(
      runId,
      {
        ...request,
        contextMode: normalized.contextMode,
        contextPackageId: normalized.contextPackageId,
        contextSelection: normalized.contextSelection,
        liveCapabilities: normalized.liveCapabilities,
      },
      agentPrincipal(sessionId),
    );
  }

  function recordOutput(runId: string, request: CreateContextWorkOutputRequest) {
    assertLocalWritable("Record context-enabled work output");
    const run = requireRun(runId);
    const validated = validateOutputRequest(run, request);
    const output: ContextWorkOutputRecord = {
      id: randomUUID(),
      runId: run.id,
      ...validated,
      createdAt: now(),
    };
    db.prepare(
      `INSERT INTO context_work_outputs (
        id, run_id, session_id, kind, title, content_ref, content_sha256,
        metadata_json, promoted_source_item_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    ).run(
      output.id,
      output.runId,
      output.sessionId ?? null,
      output.kind,
      output.title,
      output.contentRef,
      output.contentSha256,
      JSON.stringify(output.metadata),
      output.createdAt,
    );
    run.outputIds.push(output.id);
    run.updatedAt = now();
    persistRun(db, run);
    return output;
  }

  function validateOutputRequest(
    run: ContextWorkRunRecord,
    request: CreateContextWorkOutputRequest,
  ): Omit<ContextWorkOutputRecord, "id" | "runId" | "createdAt" | "promotedSourceItemId"> {
    if (request.sessionId && !run.sessionIds.includes(request.sessionId)) {
      throw httpError(400, "Work output session is not part of this run.");
    }
    if (!isOutputKind(request.kind)) throw httpError(400, "Unknown work output kind.");
    if (!/^[a-f0-9]{64}$/.test(request.contentSha256)) {
      throw httpError(400, "Work output content hash must be lowercase SHA-256.");
    }
    if (!isPlainRecord(request.metadata)) {
      throw httpError(400, "Work output metadata must be a JSON object.");
    }
    assertSafeJson(request.metadata, "output metadata");
    return {
      sessionId: request.sessionId,
      kind: request.kind,
      title: boundedText(request.title, "output title", 256),
      contentRef: boundedText(request.contentRef, "content reference", 4_096),
      contentSha256: request.contentSha256,
      metadata: structuredClone(request.metadata),
    };
  }

  function listOutputs(runId: string) {
    requireRun(runId);
    return (
      db
        .prepare("SELECT * FROM context_work_outputs WHERE run_id = ? ORDER BY created_at")
        .all(runId) as Record<string, unknown>[]
    ).map(outputFromRow);
  }

  function listOutputsForAgent(sessionId: string, runId: string) {
    const run = requireRun(runId);
    assertAgentRunAccess(run, sessionId);
    return listOutputs(runId);
  }

  function recordOutputAsAgent(
    sessionId: string,
    runId: string,
    request: CreateContextWorkOutputRequest,
  ) {
    const run = requireRun(runId);
    assertAgentRunMutationAccess(run, sessionId);
    return recordOutput(runId, request);
  }

  function validateOutputAsAgent(
    sessionId: string,
    runId: string,
    request: CreateContextWorkOutputRequest,
  ) {
    const run = requireRun(runId);
    assertAgentRunMutationAccess(run, sessionId);
    validateOutputRequest(run, request);
  }

  async function promoteOutput(
    runId: string,
    outputId: string,
    request: PromoteContextWorkOutputRequest,
  ) {
    assertLocalWritable("Promote context-enabled work output");
    if (
      request.sensitivity !== undefined &&
      !["public", "internal", "confidential", "restricted"].includes(request.sensitivity)
    ) {
      throw httpError(400, "Unknown promoted output sensitivity.");
    }
    if (
      request.position &&
      (!Number.isFinite(request.position.x) || !Number.isFinite(request.position.y))
    ) {
      throw httpError(400, "Promoted output position must use finite coordinates.");
    }
    requireRun(runId);
    const row = db
      .prepare("SELECT * FROM context_work_outputs WHERE id = ? AND run_id = ?")
      .get(outputId, runId);
    if (!row) throw httpError(404, "Unknown work output.");
    const output = outputFromRow(row as Record<string, unknown>);
    if (output.promotedSourceItemId) return output;
    if (output.contentRef !== `agent-canvas://blobs/${output.contentSha256}`) {
      throw httpError(
        409,
        "Only verified Agent Canvas managed blobs can be promoted to reusable source context.",
      );
    }
    const captured = await promoteOutputCapture(output, request);
    db.prepare(
      `UPDATE context_work_outputs
       SET promoted_source_item_id = ?
       WHERE id = ? AND run_id = ? AND promoted_source_item_id IS NULL`,
    ).run(captured.item.id, output.id, runId);
    return outputFromRow(
      db.prepare("SELECT * FROM context_work_outputs WHERE id = ?").get(output.id) as Record<
        string,
        unknown
      >,
    );
  }

  async function promoteOutputAsAgent(
    sessionId: string,
    runId: string,
    outputId: string,
    request: PromoteContextWorkOutputRequest,
  ) {
    const run = requireRun(runId);
    assertAgentRunMutationAccess(run, sessionId);
    return promoteOutput(runId, outputId, request);
  }

  async function setStatus(
    runId: string,
    status: Extract<ContextWorkRunRecord["status"], "completed" | "cancelled" | "archived">,
  ) {
    assertLocalWritable("Update context-enabled work status");
    if (!["completed", "cancelled", "archived"].includes(status)) {
      throw httpError(400, "Unsupported work-run status transition.");
    }
    const run = requireRun(runId);
    for (const sessionId of run.sessionIds) {
      grants.revokeSession(sessionId);
      await stopSession(sessionId).catch(() => undefined);
    }
    run.status = status;
    run.updatedAt = now();
    if (status === "completed") run.completedAt = run.updatedAt;
    persistRun(db, run);
    return run;
  }

  function updateForSession(sessionId: string, sessionStatus: string) {
    const rows = db
      .prepare("SELECT * FROM context_work_runs ORDER BY created_at DESC")
      .all() as Record<string, unknown>[];
    const run = rows.map(runFromRow).find((candidate) => candidate.sessionIds.at(-1) === sessionId);
    if (!run || ["completed", "failed", "cancelled", "archived"].includes(run.status)) return;
    if (sessionStatus === "needs_attention") run.status = "needs_attention";
    else if (sessionStatus === "failed") {
      run.status = "failed";
      run.diagnostic = "A work session failed.";
    } else if (sessionStatus === "finished" || sessionStatus === "stopped") {
      run.status = sessionStatus === "finished" ? "completed" : "cancelled";
      if (run.status === "completed") run.completedAt = now();
    } else if (sessionStatus === "running") run.status = "running";
    else return;
    if (sessionStatus === "running" || sessionStatus === "finished") {
      const runtimeIndex = run.sessionIds.indexOf(sessionId);
      if (runtimeIndex >= 0) {
        try {
          run.runtimeSnapshot[runtimeIndex] = resolveRuntimeSnapshot(sessionId);
        } catch {
          // Retain launch evidence; dependency health exposes unavailable runtime facts.
        }
      }
    }
    run.updatedAt = now();
    persistRun(db, run);
  }

  function requireRun(id: string) {
    const run = getRun(id);
    if (!run) throw httpError(404, "Unknown context-enabled work run.");
    return run;
  }

  function assertAgentRunAccess(run: ContextWorkRunRecord, sessionId: string) {
    if (!agentCanAccessRun(run, sessionId)) {
      throw httpError(403, "The agent session is not allowed to access this work run.");
    }
  }

  function assertAgentRunMutationAccess(run: ContextWorkRunRecord, sessionId: string) {
    if (run.createdBy !== agentPrincipal(sessionId)) {
      throw httpError(403, "Only the agent session that created this child work may mutate it.");
    }
  }

  function assertAgentDelegationCapacity(sessionId: string) {
    const principal = agentPrincipal(sessionId);
    const activeChildren = listRuns().filter(
      (run) => run.createdBy === principal && !TERMINAL_WORK_RUN_STATUSES.has(run.status),
    ).length;
    if (activeChildren >= MAX_ACTIVE_AGENT_CHILD_RUNS) {
      throw httpError(
        429,
        `Agent sessions may have at most ${MAX_ACTIVE_AGENT_CHILD_RUNS} active child work runs.`,
      );
    }
  }

  function normalizeAgentDelegatedStart(
    sessionId: string,
    request: StartContextWorkRunRequest,
  ): StartContextWorkRunRequest {
    if (request.templateId) {
      throw httpError(403, "Agent-delegated work cannot select a global work template.");
    }
    if (request.contextSelection) {
      throw httpError(403, "Agent-delegated work cannot expand context from a canvas selection.");
    }
    const caller = db
      .prepare("SELECT host_id, context_id, status, context_package_id FROM sessions WHERE id = ?")
      .get(sessionId) as Record<string, unknown> | undefined;
    if (
      !caller ||
      caller.host_id !== hostId ||
      !ACTIVE_AGENT_SESSION_STATUSES.has(String(caller.status))
    ) {
      throw httpError(403, "Agent-delegated work requires an active local caller session.");
    }
    if (
      request.contextPackageId &&
      request.contextPackageId !==
        (caller.context_package_id ? String(caller.context_package_id) : undefined)
    ) {
      throw httpError(
        403,
        "Agent-delegated work may use only the caller session's context package.",
      );
    }
    if (request.runtimeHostId && request.runtimeHostId !== String(caller.host_id)) {
      throw httpError(403, "Agent-delegated work must remain on the caller session's host.");
    }
    if (request.filesystemContextId && request.filesystemContextId !== String(caller.context_id)) {
      throw httpError(
        403,
        "Agent-delegated work must remain in the caller session's filesystem context.",
      );
    }
    if (request.projectId) {
      throw httpError(403, "Agent-delegated work cannot select a different project placement.");
    }
    return {
      ...request,
      runtimeHostId: hostId,
      filesystemContextId: String(caller.context_id),
      projectId: undefined,
      liveCapabilities: normalizeAgentLiveCapabilities(sessionId, request.liveCapabilities ?? []),
    };
  }

  function normalizeAgentLiveCapabilities(
    sessionId: string,
    requests: LiveContextCapabilityRequest[],
  ): LiveContextCapabilityRequest[] {
    const timestamp = Date.parse(now());
    const inherited = grants
      .list(sessionId)
      .filter((grant) => grant.state === "active" && Date.parse(grant.expiresAt) > timestamp);
    return requests.map((request) => {
      const grant = inherited.find(
        (candidate) =>
          candidate.integrationInstanceId === request.integrationInstanceId &&
          (!request.setupPlanId || candidate.setupPlanId === request.setupPlanId) &&
          request.capabilityProfileIds.every((id) => candidate.capabilityProfileIds.includes(id)) &&
          (request.operations ?? candidate.operations).every((operation) =>
            candidate.operations.includes(operation),
          ) &&
          (!request.resourceScope ||
            canonicalJson(request.resourceScope) === canonicalJson(candidate.resourceScope)),
      );
      if (!grant) {
        throw httpError(
          403,
          "Agent-delegated live context must be a subset of the caller session's active grant.",
        );
      }
      const remainingSeconds = Math.floor((Date.parse(grant.expiresAt) - timestamp) / 1_000);
      if (remainingSeconds < 60) {
        throw httpError(403, "The caller session's live grant is too close to expiry to delegate.");
      }
      return {
        ...request,
        setupPlanId: grant.setupPlanId,
        operations: request.operations ?? [...grant.operations],
        resourceScope: request.resourceScope
          ? structuredClone(request.resourceScope)
          : structuredClone(grant.resourceScope),
        ttlSeconds: Math.min(request.ttlSeconds ?? 900, remainingSeconds, 3_600),
      };
    });
  }

  function routeSnapshot(grant: ContextCapabilityGrantRecord): ContextWorkRouteSnapshot {
    const instance = catalog.getInstance(grant.integrationInstanceId);
    const definition = instance ? catalog.getDefinition(instance.definitionId) : undefined;
    const plan = catalog.getSetupPlan(grant.setupPlanId);
    if (!instance || !definition || !plan) {
      throw new Error("Live route provenance became unavailable during launch.");
    }
    return {
      integrationInstanceId: instance.id,
      definitionId: definition.id,
      definitionVersion: definition.version,
      instanceConfigSha256: hashCanonical(instance.config),
      routeId: plan.routeId,
      setupPlanId: plan.id,
      routeKind: plan.routeKind,
      routeInventorySha256: plan.routeInventory?.sha256,
      routeInventoryVersion: plan.routeInventory?.version,
      capabilityProfileIds: [...grant.capabilityProfileIds],
    };
  }

  function assertReproducible(run: ContextWorkRunRecord) {
    if (run.contextPackageId) {
      const exists = db
        .prepare("SELECT 1 FROM context_packages WHERE id = ?")
        .get(run.contextPackageId);
      if (!exists) throw httpError(409, "Original pinned context package is unavailable.");
    }
    for (const snapshot of run.routeSnapshot) {
      const instance = catalog.getInstance(snapshot.integrationInstanceId);
      const definition = instance ? catalog.getDefinition(instance.definitionId) : undefined;
      if (
        !instance ||
        !definition ||
        definition.id !== snapshot.definitionId ||
        definition.version !== snapshot.definitionVersion ||
        hashCanonical(instance.config) !== snapshot.instanceConfigSha256
      ) {
        throw httpError(409, "Exact reproduction is impossible because an integration changed.");
      }
      const compatiblePlan = catalog.getSetupPlan(snapshot.setupPlanId);
      if (
        !compatiblePlan ||
        compatiblePlan.definitionId !== snapshot.definitionId ||
        compatiblePlan.definitionVersion !== snapshot.definitionVersion ||
        compatiblePlan.hostId !== instance.hostId ||
        hashCanonical(compatiblePlan.config) !== snapshot.instanceConfigSha256 ||
        compatiblePlan.routeId !== snapshot.routeId ||
        compatiblePlan.routeKind !== snapshot.routeKind ||
        compatiblePlan.routeInventory?.sha256 !== snapshot.routeInventorySha256 ||
        compatiblePlan.routeInventory?.version !== snapshot.routeInventoryVersion
      ) {
        throw httpError(409, "Exact reproduction is impossible because a route version changed.");
      }
      if (
        !hasRequiredAuthorization(
          db,
          snapshot.integrationInstanceId,
          snapshot.setupPlanId,
          compatiblePlan.authorizationProfileIds,
        )
      ) {
        throw httpError(
          409,
          "Exact reproduction is impossible because its original authorization is unavailable.",
        );
      }
    }
    if (!run.sessionIds.length || run.runtimeSnapshot.length !== run.sessionIds.length) {
      throw httpError(
        409,
        "Exact reproduction is impossible because runtime provenance is incomplete.",
      );
    }
    for (const snapshot of run.runtimeSnapshot) {
      if (!snapshot.configuredModel || snapshot.configuredModel === "default") {
        throw httpError(
          409,
          "Exact reproduction is impossible because the original model was not pinned.",
        );
      }
      const current = resolveRuntimeSnapshot(snapshot.sessionId);
      if (
        current.providerInstanceId !== snapshot.providerInstanceId ||
        current.providerKind !== snapshot.providerKind ||
        current.transport !== snapshot.transport ||
        current.providerConfigSha256 !== snapshot.providerConfigSha256 ||
        current.configuredModel !== snapshot.configuredModel ||
        current.reportedModel !== snapshot.reportedModel ||
        current.modelProvider !== snapshot.modelProvider
      ) {
        throw httpError(409, "Exact reproduction is impossible because its runtime changed.");
      }
    }
  }

  return {
    listTemplates,
    createTemplate,
    listRuns,
    getRun,
    listRunsForAgent,
    getRunForAgent,
    listDependencyHealth,
    getDependencyHealth,
    start,
    startAsAgent,
    rerun,
    rerunAsAgent,
    reproduce,
    reproduceAsAgent,
    continueRun,
    continueRunAsAgent,
    recordOutput,
    recordOutputAsAgent,
    validateOutputAsAgent,
    listOutputs,
    listOutputsForAgent,
    promoteOutput,
    promoteOutputAsAgent,
    setStatus,
    updateForSession,
  };
}

function hasRequiredAuthorization(
  db: WorkDatabase,
  integrationInstanceId: string,
  setupPlanId: string,
  requiredProfileIds: string[],
) {
  if (!requiredProfileIds.length) return true;
  const rows = db
    .prepare(
      `SELECT DISTINCT binding_use.authorization_profile_id
       FROM integration_setup_plan_binding_uses binding_use
       JOIN integration_authorization_bindings binding
         ON binding.id = binding_use.binding_id
        AND binding.authorization_profile_id = binding_use.authorization_profile_id
       WHERE binding.integration_instance_id = ?
         AND binding.state = 'active'
         AND (binding.expires_at IS NULL OR datetime(binding.expires_at) > datetime('now'))
         AND binding_use.setup_plan_id = ?`,
    )
    .all(integrationInstanceId, setupPlanId) as Record<string, unknown>[];
  const active = new Set(rows.map((row) => String(row.authorization_profile_id)));
  return requiredProfileIds.every((id) => active.has(id));
}

function agentPrincipal(sessionId: string) {
  return `agent-session:${sessionId}`;
}

function agentCanAccessRun(run: ContextWorkRunRecord, sessionId: string) {
  return run.createdBy === agentPrincipal(sessionId) || run.sessionIds.includes(sessionId);
}

function assertRuntimeMatches(run: ContextWorkRunRecord, runtime: ContextWorkRuntimeSnapshot) {
  if (
    runtime.providerKind !== run.runtimeAdapter ||
    (run.providerInstanceId && runtime.providerInstanceId !== run.providerInstanceId)
  ) {
    throw new Error("The launched runtime does not match the selected provider instance.");
  }
}

function validateContextSelection(input: {
  runtimeAdapter: "claude-code" | "codex-cli";
  prompt: string;
  contextMode?: ContextWorkTemplateRecord["contextMode"];
  contextPackageId?: string;
  liveCapabilities?: ContextWorkTemplateRecord["liveCapabilities"];
}) {
  if (input.runtimeAdapter !== "claude-code" && input.runtimeAdapter !== "codex-cli") {
    throw httpError(400, "Unknown work runtime adapter.");
  }
  if (
    input.contextMode !== undefined &&
    !["pinned", "live", "hybrid"].includes(input.contextMode)
  ) {
    throw httpError(400, "Unknown work context mode.");
  }
  if (
    input.contextPackageId !== undefined &&
    (!input.contextPackageId.trim() || Buffer.byteLength(input.contextPackageId) > 256)
  ) {
    throw httpError(400, "Work context package id is invalid.");
  }
  validateLiveCapabilities(input.liveCapabilities ?? []);
  return resolveSessionContextMode({
    runtimeAdapter: input.runtimeAdapter,
    prompt: input.prompt,
    contextMode: input.contextMode,
    contextPackageId: input.contextPackageId,
    liveCapabilities: input.liveCapabilities,
  });
}

function resolveRuntimePlacement(
  db: WorkDatabase,
  owningHostId: string,
  input: {
    runtimeHostId?: string;
    filesystemContextId?: string;
    projectId?: string;
  },
): {
  runtimeHostId: string;
  filesystemContextId?: string;
  projectId?: string;
} {
  let filesystemContextId = boundedOptionalIdentifier(
    input.filesystemContextId,
    "filesystem context id",
  );
  const projectId = boundedOptionalIdentifier(input.projectId, "project id");
  let runtimeHostId = boundedOptionalIdentifier(input.runtimeHostId, "runtime host id");

  if (!filesystemContextId && !projectId) {
    const localContexts = db
      .prepare("SELECT id FROM filesystem_contexts WHERE host_id = ? ORDER BY id")
      .all(owningHostId) as Record<string, unknown>[];
    if (localContexts.length === 1) filesystemContextId = String(localContexts[0].id);
    else {
      throw httpError(
        400,
        "A filesystem context or project is required to place context-enabled work.",
      );
    }
  }

  if (filesystemContextId) {
    const context = db
      .prepare("SELECT host_id FROM filesystem_contexts WHERE id = ?")
      .get(filesystemContextId) as Record<string, unknown> | undefined;
    if (!context) throw httpError(400, `Unknown filesystem context: ${filesystemContextId}`);
    const contextHostId = String(context.host_id);
    if (runtimeHostId && runtimeHostId !== contextHostId) {
      throw httpError(400, "The runtime host does not own the selected filesystem context.");
    }
    runtimeHostId = contextHostId;
  }

  if (projectId && !db.prepare("SELECT 1 FROM projects WHERE id = ?").get(projectId)) {
    throw httpError(400, `Unknown project: ${projectId}`);
  }
  runtimeHostId ??= owningHostId;
  if (runtimeHostId !== owningHostId) {
    throw httpError(
      409,
      "Remote-host context-enabled work is not supported by this orchestration path yet.",
    );
  }
  return { runtimeHostId, filesystemContextId, projectId };
}

function boundedOptionalIdentifier(value: string | undefined, label: string) {
  if (value === undefined) return undefined;
  const normalized = value.trim();
  if (!normalized || Buffer.byteLength(normalized) > 256) {
    throw httpError(400, `Work ${label} is invalid.`);
  }
  return normalized;
}

function persistRun(db: WorkDatabase, run: ContextWorkRunRecord) {
  db.prepare(
    `INSERT INTO context_work_runs (
      id, template_id, parent_run_id, reproduction_of_run_id, form, status,
      objective, prompt, runtime_adapter, provider_instance_id, runtime_host_id,
      filesystem_context_id, project_id, context_mode, context_package_id,
      context_selection_json, live_capabilities_json, capability_grant_ids_json, session_ids_json,
      route_snapshot_json, runtime_snapshot_json, output_ids_json, diagnostic, created_by,
      created_at, updated_at, completed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      status = excluded.status,
      context_mode = excluded.context_mode,
      provider_instance_id = excluded.provider_instance_id,
      runtime_host_id = excluded.runtime_host_id,
      filesystem_context_id = excluded.filesystem_context_id,
      project_id = excluded.project_id,
      context_package_id = excluded.context_package_id,
      context_selection_json = excluded.context_selection_json,
      live_capabilities_json = excluded.live_capabilities_json,
      capability_grant_ids_json = excluded.capability_grant_ids_json,
      session_ids_json = excluded.session_ids_json,
      route_snapshot_json = excluded.route_snapshot_json,
      runtime_snapshot_json = excluded.runtime_snapshot_json,
      output_ids_json = excluded.output_ids_json,
      diagnostic = excluded.diagnostic,
      updated_at = excluded.updated_at,
      completed_at = excluded.completed_at`,
  ).run(
    run.id,
    run.templateId ?? null,
    run.parentRunId ?? null,
    run.reproductionOfRunId ?? null,
    run.form,
    run.status,
    run.objective,
    run.prompt,
    run.runtimeAdapter,
    run.providerInstanceId ?? null,
    run.runtimeHostId ?? null,
    run.filesystemContextId ?? null,
    run.projectId ?? null,
    run.contextMode,
    run.contextPackageId ?? null,
    run.contextSelection ? JSON.stringify(run.contextSelection) : null,
    JSON.stringify(run.liveCapabilities),
    JSON.stringify(run.capabilityGrantIds),
    JSON.stringify(run.sessionIds),
    JSON.stringify(run.routeSnapshot),
    JSON.stringify(run.runtimeSnapshot),
    JSON.stringify(run.outputIds),
    run.diagnostic ?? null,
    run.createdBy,
    run.createdAt,
    run.updatedAt,
    run.completedAt ?? null,
  );
}

function templateFromRow(row: Record<string, unknown>): ContextWorkTemplateRecord {
  return {
    id: String(row.id),
    title: String(row.title),
    objective: String(row.objective),
    prompt: String(row.prompt),
    runtimeAdapter: String(row.runtime_adapter) as ContextWorkTemplateRecord["runtimeAdapter"],
    providerInstanceId: row.provider_instance_id ? String(row.provider_instance_id) : undefined,
    runtimeHostId: row.runtime_host_id ? String(row.runtime_host_id) : undefined,
    filesystemContextId: row.filesystem_context_id ? String(row.filesystem_context_id) : undefined,
    projectId: row.project_id ? String(row.project_id) : undefined,
    contextMode: String(row.context_mode) as ContextWorkTemplateRecord["contextMode"],
    contextPackageId: row.context_package_id ? String(row.context_package_id) : undefined,
    contextSelection: row.context_selection_json
      ? JSON.parse(String(row.context_selection_json))
      : undefined,
    liveCapabilities: JSON.parse(String(row.live_capabilities_json)),
    createdBy: String(row.created_by),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function runFromRow(row: Record<string, unknown>): ContextWorkRunRecord {
  return {
    id: String(row.id),
    templateId: row.template_id ? String(row.template_id) : undefined,
    parentRunId: row.parent_run_id ? String(row.parent_run_id) : undefined,
    reproductionOfRunId: row.reproduction_of_run_id
      ? String(row.reproduction_of_run_id)
      : undefined,
    form: String(row.form) as ContextWorkRunRecord["form"],
    status: String(row.status) as ContextWorkRunRecord["status"],
    objective: String(row.objective),
    prompt: String(row.prompt),
    runtimeAdapter: String(row.runtime_adapter) as ContextWorkRunRecord["runtimeAdapter"],
    providerInstanceId: row.provider_instance_id ? String(row.provider_instance_id) : undefined,
    runtimeHostId: row.runtime_host_id ? String(row.runtime_host_id) : undefined,
    filesystemContextId: row.filesystem_context_id ? String(row.filesystem_context_id) : undefined,
    projectId: row.project_id ? String(row.project_id) : undefined,
    contextMode: String(row.context_mode) as ContextWorkRunRecord["contextMode"],
    contextPackageId: row.context_package_id ? String(row.context_package_id) : undefined,
    contextSelection: row.context_selection_json
      ? JSON.parse(String(row.context_selection_json))
      : undefined,
    liveCapabilities: JSON.parse(String(row.live_capabilities_json)),
    capabilityGrantIds: JSON.parse(String(row.capability_grant_ids_json)),
    sessionIds: JSON.parse(String(row.session_ids_json)),
    routeSnapshot: JSON.parse(String(row.route_snapshot_json)),
    runtimeSnapshot: JSON.parse(String(row.runtime_snapshot_json ?? "[]")),
    outputIds: JSON.parse(String(row.output_ids_json)),
    diagnostic: row.diagnostic ? String(row.diagnostic) : undefined,
    createdBy: String(row.created_by),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    completedAt: row.completed_at ? String(row.completed_at) : undefined,
  };
}

function outputFromRow(row: Record<string, unknown>): ContextWorkOutputRecord {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    sessionId: row.session_id ? String(row.session_id) : undefined,
    kind: String(row.kind) as ContextWorkOutputRecord["kind"],
    title: String(row.title),
    contentRef: String(row.content_ref),
    contentSha256: String(row.content_sha256),
    metadata: JSON.parse(String(row.metadata_json)),
    promotedSourceItemId: row.promoted_source_item_id
      ? String(row.promoted_source_item_id)
      : undefined,
    createdAt: String(row.created_at),
  };
}

function boundedText(value: string | undefined, label: string, max: number) {
  const text = value?.trim();
  if (!text) throw httpError(400, `Work ${label} is required.`);
  if (Buffer.byteLength(text) > max) throw httpError(413, `Work ${label} is too large.`);
  return text;
}

function assertSafeJson(value: unknown, label: string) {
  let encoded: string | undefined;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw httpError(400, `Work ${label} must be valid JSON.`);
  }
  if (encoded === undefined) throw httpError(400, `Work ${label} must be valid JSON.`);
  if (Buffer.byteLength(encoded) > 128 * 1024) throw httpError(413, `Work ${label} is too large.`);
  const visit = (candidate: unknown) => {
    if (!candidate || typeof candidate !== "object") return;
    for (const [key, child] of Object.entries(candidate as Record<string, unknown>)) {
      if (/(?:password|secret|token|api[_-]?key|authorization|cookie)/i.test(key)) {
        throw httpError(400, `Work ${label} cannot contain credential-like fields.`);
      }
      visit(child);
    }
  };
  visit(value);
}

function validateLiveCapabilities(value: unknown) {
  if (!Array.isArray(value) || value.length > 32) {
    throw httpError(400, "Work live capabilities must be an array of at most 32 entries.");
  }
  for (const capability of value) {
    if (!isPlainRecord(capability)) throw httpError(400, "Work live capability is invalid.");
    if (
      typeof capability.integrationInstanceId !== "string" ||
      !capability.integrationInstanceId.trim() ||
      capability.integrationInstanceId.length > 256
    ) {
      throw httpError(400, "Work live capability integration instance is invalid.");
    }
    if (
      !Array.isArray(capability.capabilityProfileIds) ||
      !capability.capabilityProfileIds.length ||
      capability.capabilityProfileIds.length > 32 ||
      capability.capabilityProfileIds.some(
        (id) => typeof id !== "string" || !id.trim() || id.length > 128,
      )
    ) {
      throw httpError(400, "Work live capability profiles are invalid.");
    }
    if (
      capability.setupPlanId !== undefined &&
      (typeof capability.setupPlanId !== "string" ||
        !capability.setupPlanId.trim() ||
        capability.setupPlanId.length > 256)
    ) {
      throw httpError(400, "Work live capability setup plan is invalid.");
    }
    if (
      capability.operations !== undefined &&
      (!Array.isArray(capability.operations) ||
        capability.operations.some(
          (operation) => !["discover", "read", "capture"].includes(String(operation)),
        ))
    ) {
      throw httpError(400, "Work live capability operations are invalid.");
    }
    if (
      capability.ttlSeconds !== undefined &&
      (!Number.isInteger(capability.ttlSeconds) ||
        Number(capability.ttlSeconds) < 60 ||
        Number(capability.ttlSeconds) > 3_600)
    ) {
      throw httpError(400, "Work live capability TTL must be between 60 and 3600 seconds.");
    }
    if (capability.resourceScope !== undefined) {
      if (
        !isPlainRecord(capability.resourceScope) ||
        Object.entries(capability.resourceScope).length > 32 ||
        Object.values(capability.resourceScope).some(
          (scope) => typeof scope !== "string" || scope.length > 512,
        )
      ) {
        throw httpError(400, "Work live capability resource scope is invalid.");
      }
    }
  }
  assertSafeJson(value, "live capability policy");
}

function validateContextSelector(
  selection: ContextWorkContextSelection | undefined,
  explicitPackageId: string | undefined,
) {
  if (!selection) return;
  if (explicitPackageId) {
    throw httpError(400, "Work context must use either an exact package or a current selector.");
  }
  if (!isPlainRecord(selection)) throw httpError(400, "Work context selector is invalid.");
  const validateIds = (value: unknown, required: boolean) => {
    if (
      !Array.isArray(value) ||
      (required && value.length === 0) ||
      value.length > 256 ||
      value.some((id) => typeof id !== "string" || !id.trim() || id.length > 256)
    ) {
      throw httpError(400, "Work context selector object ids are invalid.");
    }
  };
  validateIds(selection.selectedObjectIds, selection.scopeKind !== "whole_canvas");
  if (selection.explicitExtraObjectIds !== undefined) {
    validateIds(selection.explicitExtraObjectIds, false);
  }
  if (
    selection.canvasId !== undefined &&
    (!selection.canvasId.trim() || selection.canvasId.length > 256)
  ) {
    throw httpError(400, "Work context selector canvas id is invalid.");
  }
  if (
    selection.scopeKind !== undefined &&
    ![
      "selected_object",
      "direct_neighbors",
      "provenance_chain",
      "branch",
      "workspace",
      "selected_subgraph",
      "whole_canvas",
    ].includes(selection.scopeKind)
  ) {
    throw httpError(400, "Work context selector scope is invalid.");
  }
  if (
    selection.tokenBudget !== undefined &&
    (!Number.isInteger(selection.tokenBudget) ||
      selection.tokenBudget < 256 ||
      selection.tokenBudget > 1_000_000)
  ) {
    throw httpError(400, "Work context selector token budget is invalid.");
  }
  assertSafeJson(selection, "context selector");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isOutputKind(value: string): value is ContextWorkOutputKind {
  return [
    "report",
    "conversation_decision",
    "canvas_artifact",
    "visualization",
    "dataset_snapshot",
    "plan",
    "code_change",
    "file_artifact",
  ].includes(value);
}

export function hashCanonical(value: unknown) {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
