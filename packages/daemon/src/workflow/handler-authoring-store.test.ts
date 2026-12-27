import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  workflowExecutableDigest,
  type WorkflowExecutableDocumentV5,
  type WorkflowLocalHandlerDefinition,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createWorkflowStore } from "./store";
import { createWorkflowAuthoringProposalStore } from "./authoring-proposals";
import { createSelectedWorkflowAuthoringActions } from "./selected-authoring";
import { createWorkflowActions } from "./actions";
import { createPreparedWorkflowActivation } from "./activation";
import { createWorkflowPrimitivesCoordinator } from "./primitives-coordinator";
import { createWorkflowPrimitivesStore } from "./primitives-store";
import type { WorkflowPreparation } from "./preparation";
import type { WorkflowPrimitiveDeploymentActions } from "./primitive-deployment-actions";

const databases: Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});
const actor = { kind: "human" as const, id: "test" };
const port = (id: string, type: string) => ({ id, schema: { type }, required: true });
function base(): WorkflowExecutableDocumentV5 {
  return {
    documentSchemaVersion: 5,
    title: "Release",
    triggers: [{ kind: "manual", id: "manual" }],
    inputs: [],
    outputs: [],
    steps: [],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
    primitives: {
      state: [],
      events: [],
      schedules: [],
      admission: {
        kind: "start_or_signal",
        entityKey: { kind: "literal", value: "repo" },
        maxPendingEvents: 100,
      },
    },
  };
}
function localHandler(code = "a"): WorkflowLocalHandlerDefinition {
  const inputs = [port("events", "array"), port("workflowContext", "object")];
  const outputs = [port("workflowResult", "object")];
  return {
    id: "update-plan",
    title: "Update release plan",
    document: {
      ...base(),
      inputs,
      outputs,
      steps: [
        {
          id: "update",
          title: "Update",
          kind: "script",
          dependsOn: [],
          dependencyJoin: { kind: "all" },
          inputPorts: inputs,
          outputPorts: outputs,
          script: {
            kind: "asset",
            reference: { id: "unit-fixture", digest: `sha256:${code.repeat(64)}` },
          },
          environment: { id: "unit-fixture", version: 1 },
          authority: { mode: "read_only" },
        },
      ],
      dataBindings: [
        ...inputs.map((input) => ({
          id: input.id,
          source: { kind: "workflow_input" as const, inputId: input.id },
          target: { kind: "step_input" as const, stepId: "update", inputId: input.id },
        })),
        {
          id: "result",
          source: { kind: "step_output", stepId: "update", outputId: "workflowResult" },
          availability: { kind: "always" },
          target: { kind: "workflow_output", outputId: "workflowResult" },
        },
      ],
    },
  };
}
function root(): WorkflowExecutableDocumentV5 {
  return {
    ...base(),
    localHandlers: [localHandler()],
    primitives: { ...base().primitives, events: [{ type: "merged", schema: { type: "object" } }] },
    steps: [
      {
        id: "plan",
        title: "Plan",
        kind: "event_loop",
        dependsOn: [],
        dependencyJoin: { kind: "all" },
        inputPorts: [],
        outputPorts: [],
        batchSize: 20,
        completion: { kind: "approval" },
        handlerBudget: { timeoutMs: 30_000, maxChildRuns: 10 },
        handlers: ["merged", "workflow.state.changed"].map((eventType) => ({
          eventType,
          eventsInputId: "events",
          target: { kind: "local" as const, id: "update-plan" },
        })),
      },
    ],
  };
}
function fixture() {
  const db = new Database(":memory:");
  databases.push(db);
  initializeDaemonDatabase(db);
  const store = createWorkflowStore({
    db,
    branchJoinRuntimeSupported: true,
    controlRuntimeSupported: true,
  });
  return { db, store };
}

test("activation atomically pins one private handler for both events and reuses unchanged versions", () => {
  const { store } = fixture();
  const source = root();
  store.createWorkflowDraft({ workflowId: "owner", executable: source, actor });
  const request = {
    workflowId: "owner",
    expectedRevision: 0,
    expectedLayoutRevision: 0,
    actor,
    preflightIssues: [],
  };
  const first = store.activateWorkflowDraft(request).version;
  expect(store.listWorkflows().map((workflow) => workflow.id)).toEqual(["owner"]);
  expect(store.listOwnedHandlers("owner")).toHaveLength(1);
  expect(first.executable).not.toHaveProperty("localHandlers");
  const loop = first.executable.steps[0]!;
  if (loop.kind !== "event_loop") throw new Error("Expected loop");
  expect(loop.handlers[0]!.target).toEqual(loop.handlers[1]!.target);
  const target = loop.handlers[0]!.target;
  if (!("workflowId" in target)) throw new Error("Uncompiled target");
  expect(store.getWorkflowVersion(target.workflowId, target.version)?.digest).toBe(target.digest);
  expect(store.getWorkflowVersionSource("owner", first.version)).toEqual(source);
  expect(store.activateWorkflowDraft(request).version.version).toBe(first.version);
  expect(store.listWorkflowVersions(target.workflowId)).toHaveLength(1);
  const reopened = createWorkflowStore({
    db: databases.at(-1)!,
    controlRuntimeSupported: true,
    branchJoinRuntimeSupported: true,
  });
  expect(reopened.getWorkflowVersion("owner", 1)?.executable).toEqual(first.executable);
});

test("editing a handler creates a new private version without changing the previous root snapshot", () => {
  const { store } = fixture();
  store.createWorkflowDraft({ workflowId: "owner", executable: root(), actor });
  const first = store.activateWorkflowDraft({
    workflowId: "owner",
    expectedRevision: 0,
    expectedLayoutRevision: 0,
    actor,
    preflightIssues: [],
  }).version;
  const changed = store.mutateWorkflowDraft({
    workflowId: "owner",
    expectedRevision: 0,
    expectedLayoutRevision: 0,
    idempotencyKey: "edit",
    actor,
    mutations: [{ type: "upsert_local_handler", handler: localHandler("b") }],
  });
  const second = store.activateWorkflowDraft({
    workflowId: "owner",
    expectedRevision: changed.draft.revision,
    expectedLayoutRevision: changed.draft.layoutRevision,
    actor,
    preflightIssues: [],
  }).version;
  expect(second.version).toBe(2);
  expect(second.digest).not.toBe(first.digest);
  expect(store.getWorkflowVersion("owner", 1)?.executableSnapshot).toBe(first.executableSnapshot);
});

test("a failure writing the root rolls back every private version and ownership record", () => {
  const { db, store } = fixture();
  store.createWorkflowDraft({ workflowId: "owner", executable: root(), actor });
  db.exec(
    "CREATE TRIGGER fail_root BEFORE INSERT ON workflow_versions WHEN NEW.workflow_id = 'owner' BEGIN SELECT RAISE(ABORT, 'injected failure'); END",
  );
  expect(() =>
    store.activateWorkflowDraft({
      workflowId: "owner",
      expectedRevision: 0,
      expectedLayoutRevision: 0,
      actor,
      preflightIssues: [],
    }),
  ).toThrow("injected failure");
  expect(store.listOwnedHandlers("owner")).toEqual([]);
  expect(db.prepare("SELECT COUNT(*) AS count FROM workflow_versions").get()).toEqual({ count: 0 });
  expect(store.listWorkflows(true)).toHaveLength(1);
});

test("authoring reports fabricated references before Save, including a script digest masquerading as a workflow", () => {
  const { db, store } = fixture();
  const proposals = createWorkflowAuthoringProposalStore(db, store);
  const proposal = proposals.create({
    goal: "Release",
    hostId: "host",
    runtimeAdapter: "claude-code",
    providerInstanceId: "claude-sdk",
  });
  const source = root();
  delete source.localHandlers;
  const loop = source.steps[0]!;
  if (loop.kind !== "event_loop") throw new Error("Expected loop");
  loop.handlers = loop.handlers.map((handler) => ({
    ...handler,
    target: { workflowId: "invented-handler", version: 1, digest: `sha256:${"a".repeat(64)}` },
  }));
  const updated = proposals.update(proposal.id, { expectedRevision: 0, executable: source });
  expect(
    updated.issues.filter((issue) => issue.code === "workflow_version_unresolved"),
  ).toHaveLength(2);
});

test("dangling local handlers and nested loops fail before publishing any versions", () => {
  const { store } = fixture();
  const dangling = root();
  delete dangling.localHandlers;
  expect(
    store
      .compileWorkflowDraft("owner", dangling)
      .issues.some((issue) => issue.code === "handler_source_unresolved"),
  ).toBe(true);
  const nested = root();
  nested.localHandlers![0]!.document.steps = root().steps;
  expect(
    store
      .compileWorkflowDraft("owner", nested)
      .issues.some((issue) => issue.code === "nested_event_loop_unsupported"),
  ).toBe(true);
  expect(store.listWorkflows()).toEqual([]);
});

test("existing v5 definitions without local authoring metadata keep their canonical bytes", () => {
  const { store } = fixture();
  const source = localHandler().document;
  store.createWorkflowDraft({ workflowId: "existing", executable: source, actor });
  const active = store.activateWorkflowDraft({
    workflowId: "existing",
    expectedRevision: 0,
    expectedLayoutRevision: 0,
    actor,
    preflightIssues: [],
  }).version;
  expect(active.digest).toBe(workflowExecutableDigest(source));
  expect(active.executable).toEqual(source);
  expect(store.getWorkflowVersionSource("existing", 1)).toBeUndefined();
});

test("publication replaces local references atomically, is replay safe, and requires a human", () => {
  const { store } = fixture();
  store.createWorkflowDraft({ workflowId: "owner", executable: root(), actor });
  const request = {
    workflowId: "owner",
    handlerId: "update-plan",
    title: "Release planner",
    expectedRevision: 0,
    expectedLayoutRevision: 0,
    expectedLibraryVersion: 0,
    idempotencyKey: "publish",
    actor,
  };
  const published = store.publishWorkflowHandler(request);
  expect(store.getWorkflow("owner")?.activeVersion).toBeUndefined();
  expect(published.library.version).toBe(1);
  expect(
    published.draft.executable.documentSchemaVersion === 5 &&
      published.draft.executable.localHandlers,
  ).toEqual([]);
  expect(store.publishWorkflowHandler(request)).toEqual(published);
  expect(store.listHandlerLibraryVersions()).toHaveLength(1);
  expect(() => store.publishWorkflowHandler({ ...request, title: "Different" })).toThrow(
    "idempotency",
  );
  expect(() =>
    store.publishWorkflowHandler({ ...request, actor: { kind: "agent", id: "agent" } }),
  ).toThrow("explicit user action");
  expect(
    store
      .compileWorkflowDraft("owner", published.draft.executable)
      .issues.filter((issue) => issue.severity === "error"),
  ).toEqual([]);
});

test("consumer access is required, owner bindings never enter the library, and versions stay pinned", () => {
  const { store } = fixture();
  const source = root();
  const script = source.localHandlers![0]!.document.steps[0]!;
  if (script.kind !== "script") throw new Error("Expected script");
  script.authority = { mode: "external_write", allowedIntegrationIds: ["github"] };
  script.credentials = [
    {
      integrationId: "github",
      bindingId: "owner-secret-reference",
      field: "token",
      environmentVariable: "GITHUB_TOKEN",
    },
  ];
  store.createWorkflowDraft({ workflowId: "owner", executable: source, actor });
  const published = store.publishWorkflowHandler({
    workflowId: "owner",
    handlerId: "update-plan",
    title: "Release planner",
    expectedRevision: 0,
    expectedLayoutRevision: 0,
    expectedLibraryVersion: 0,
    idempotencyKey: "publish",
    actor,
  });
  expect(JSON.stringify(published.library)).not.toContain("owner-secret-reference");
  const consumer = root();
  delete consumer.localHandlers;
  const loop = consumer.steps[0]!;
  if (loop.kind !== "event_loop") throw new Error("Expected loop");
  const target = {
    kind: "library" as const,
    id: published.library.id,
    version: 1,
    digest: published.library.digest,
  };
  loop.handlers = loop.handlers.map((handler) => ({ ...handler, target }));
  expect(
    store
      .compileWorkflowDraft("consumer", consumer)
      .issues.some((issue) => issue.code === "handler_binding_required"),
  ).toBe(true);
  loop.handlers = loop.handlers.map((handler) => ({
    ...handler,
    target: {
      ...target,
      bindings: {
        update: {
          authority: { mode: "external_write", allowedIntegrationIds: ["github"] },
          environment: { id: "consumer-runtime", version: 1 },
          credentials: [
            {
              integrationId: "github",
              bindingId: "consumer-connection",
              field: "token",
              environmentVariable: "GITHUB_TOKEN",
            },
          ],
        },
      },
    },
  }));
  const compiled = store.compileWorkflowDraft("consumer", consumer);
  expect(compiled.issues.filter((issue) => issue.severity === "error")).toEqual([]);
  expect(JSON.stringify(compiled.handlers)).toContain("consumer-connection");
  expect(JSON.stringify(compiled.handlers)).not.toContain("owner-secret-reference");
});

test("publication draft mutation failure rolls back the library and receipt", () => {
  const { db, store } = fixture();
  store.createWorkflowDraft({ workflowId: "owner", executable: root(), actor });
  db.exec(
    "CREATE TRIGGER fail_draft BEFORE UPDATE ON workflow_drafts BEGIN SELECT RAISE(ABORT, 'draft write failed'); END",
  );
  expect(() =>
    store.publishWorkflowHandler({
      workflowId: "owner",
      handlerId: "update-plan",
      title: "Release planner",
      expectedRevision: 0,
      expectedLayoutRevision: 0,
      expectedLibraryVersion: 0,
      idempotencyKey: "publish",
      actor,
    }),
  ).toThrow("draft write failed");
  expect(store.listHandlerLibraryVersions()).toEqual([]);
  expect(db.prepare("SELECT COUNT(*) AS count FROM workflow_handler_publications").get()).toEqual({
    count: 0,
  });
});

test("local copies and explicit library adoption preserve earlier consumers and version snapshots", () => {
  const { store } = fixture();
  store.createWorkflowDraft({ workflowId: "owner", executable: root(), actor });
  const publish = store.publishWorkflowHandler({
    workflowId: "owner",
    handlerId: "update-plan",
    title: "Planner",
    expectedRevision: 0,
    expectedLayoutRevision: 0,
    expectedLibraryVersion: 0,
    idempotencyKey: "publish",
    actor,
  });
  store.createWorkflowDraft({
    workflowId: "consumer",
    executable: publish.draft.executable,
    actor,
  });
  const first = store.activateWorkflowDraft({
    workflowId: "consumer",
    expectedRevision: 0,
    expectedLayoutRevision: 0,
    actor,
    preflightIssues: [],
  }).version;
  const copyRequest = {
    workflowId: "owner",
    stepId: "plan",
    eventType: "merged",
    expectedRevision: publish.draft.revision,
    expectedLayoutRevision: publish.draft.layoutRevision,
    idempotencyKey: "copy",
    actor,
  };
  const copied = store.localizeWorkflowHandler(copyRequest);
  expect(store.localizeWorkflowHandler(copyRequest)).toEqual(copied);
  expect(() =>
    store.localizeWorkflowHandler({ ...copyRequest, idempotencyKey: "stale-copy" }),
  ).toThrow();
  if (copied.draft.executable.documentSchemaVersion !== 5) throw new Error("Expected v5");
  const local = copied.draft.executable.localHandlers![0]!;
  const changed = store.mutateWorkflowDraft({
    workflowId: "owner",
    expectedRevision: copied.draft.revision,
    expectedLayoutRevision: copied.draft.layoutRevision,
    idempotencyKey: "edit-copy",
    actor,
    mutations: [
      {
        type: "upsert_local_handler",
        handler: { ...local, document: { ...local.document, description: "Updated planner" } },
      },
    ],
  });
  const updated = store.publishWorkflowHandler({
    workflowId: "owner",
    handlerId: local.id,
    title: "Planner",
    libraryId: publish.library.id,
    expectedLibraryVersion: 1,
    expectedRevision: changed.draft.revision,
    expectedLayoutRevision: changed.draft.layoutRevision,
    idempotencyKey: "publish-update",
    actor,
  });
  expect(updated.library.version).toBe(2);
  expect(store.getWorkflowDraft("consumer")!.executable).toEqual(publish.draft.executable);
  expect(store.getWorkflowVersion("consumer", 1)!.executableSnapshot).toBe(
    first.executableSnapshot,
  );
  const loop = publish.draft.executable.steps[0]!;
  if (loop.kind !== "event_loop") throw new Error("Expected loop");
  const adopted = store.mutateWorkflowDraft({
    workflowId: "consumer",
    expectedRevision: 0,
    expectedLayoutRevision: 0,
    idempotencyKey: "adopt",
    actor,
    mutations: [
      {
        type: "replace_step_v5",
        stepId: loop.id,
        step: {
          ...loop,
          handlers: loop.handlers.map((handler) => ({
            ...handler,
            target: {
              ...handler.target,
              kind: "library",
              id: updated.library.id,
              version: 2,
              digest: updated.library.digest,
            },
          })),
        },
      },
    ],
  });
  const second = store.activateWorkflowDraft({
    workflowId: "consumer",
    expectedRevision: adopted.draft.revision,
    expectedLayoutRevision: adopted.draft.layoutRevision,
    actor,
    preflightIssues: [],
  }).version;
  expect(second.version).toBe(2);
  expect(second.digest).not.toBe(first.digest);
  expect(store.getWorkflowVersion("consumer", 1)!.executableSnapshot).toBe(
    first.executableSnapshot,
  );
});

test("handler batch and result ports must be compatible before activation", () => {
  const { store } = fixture();
  const source = root();
  source.localHandlers![0]!.document.inputs[0]!.schema = { type: "string" };
  const issues = store.compileWorkflowDraft("owner", source).issues;
  expect(issues.some((issue) => issue.code === "event_handler_input_missing")).toBe(true);
  expect(store.listWorkflows(true)).toEqual([]);
});

test("selected authoring proposal creation is idempotent across a reopened store and later edits", () => {
  const { db, store } = fixture();
  store.createWorkflowDraft({ workflowId: "owner", executable: root(), actor });
  const proposals = createWorkflowAuthoringProposalStore(db, store);
  const request = {
    workflowId: "owner",
    expectedRevision: 0,
    expectedLayoutRevision: 0,
    goal: "Edit the handler",
    hostId: "host",
    runtimeAdapter: "claude-code" as const,
    providerInstanceId: "claude-sdk",
  };
  const created = proposals.create(request, "selected:request");
  proposals.update(created.id, {
    expectedRevision: 0,
    mutations: [{ type: "upsert_local_handler", handler: localHandler("b") }],
  });
  store.mutateWorkflowDraft({
    workflowId: "owner",
    expectedRevision: 0,
    expectedLayoutRevision: 0,
    idempotencyKey: "independent-edit",
    actor,
    mutations: [{ type: "upsert_local_handler", handler: localHandler("c") }],
  });
  const reopened = createWorkflowAuthoringProposalStore(db, store);
  expect(reopened.create(request, "selected:request")).toMatchObject({
    id: created.id,
    revision: 1,
  });
  expect(() =>
    reopened.create({ ...request, goal: "Different request" }, "selected:request"),
  ).toThrow("idempotency");
  expect(() => reopened.create(request, "selected:new-request")).toThrow("changed");
});

test("published agent handlers require each consumer to choose its own execution profile", () => {
  const { store } = fixture();
  const source = root();
  const handler = source.localHandlers![0]!;
  const script = handler.document.steps[0]!;
  handler.document.steps = [
    {
      id: script.id,
      title: script.title,
      dependsOn: [],
      dependencyJoin: { kind: "all" },
      inputPorts: script.inputPorts,
      outputPorts: script.outputPorts,
      kind: "agent",
      objective: "Summarize events",
      execution: {
        profileId: "owner-agent",
        context: { kind: "run_default" },
        capabilityReferences: [],
        skillReferences: [],
        mcpReferences: [],
        authority: { mode: "read_only" },
        limits: {},
        resultContract: { acceptance: "capture_only" },
      },
    },
  ];
  store.createWorkflowDraft({ workflowId: "owner", executable: source, actor });
  const published = store.publishWorkflowHandler({
    workflowId: "owner",
    handlerId: handler.id,
    title: "Agent planner",
    expectedRevision: 0,
    expectedLayoutRevision: 0,
    expectedLibraryVersion: 0,
    idempotencyKey: "agent-publication",
    actor,
  });
  const definition = published.library.definition.document.steps[0]!;
  expect(definition.kind === "agent" && definition.execution.profileId).toBe(
    "consumer-agent:update",
  );
  const consumer = structuredClone(published.draft.executable);
  const loop = consumer.steps[0]!;
  if (loop.kind !== "event_loop") throw new Error("Expected loop");
  loop.handlers = loop.handlers.map((handler) => ({
    ...handler,
    target: {
      ...handler.target,
      kind: "library" as const,
      id: published.library.id,
      version: published.library.version,
      digest: published.library.digest,
      bindings: { update: { authority: { mode: "read_only" as const } } },
    },
  }));
  expect(
    store
      .compileWorkflowDraft("consumer", consumer)
      .issues.some((issue) => issue.code === "handler_agent_profile_required"),
  ).toBe(true);
});

test("selected handler steps resolve inside the owning revision before staging a proposal", async () => {
  const { store } = fixture();
  store.createWorkflowDraft({ workflowId: "owner", executable: root(), actor });
  let context: unknown;
  const actions = createSelectedWorkflowAuthoringActions({
    store,
    launchAuthoringSession: async () => {
      throw new Error("Must use the scoped proposal path");
    },
    stageAuthoringProposal: async (draft, _request, selection) => {
      expect(draft.workflowId).toBe("owner");
      context = selection;
      return {
        proposalId: "unit-proposal",
        operation: {
          id: "unit-launch",
          idempotencyKey: "unit",
          hostId: "host",
          repositoryKey: "context",
          reservedSessionId: "unit-session",
          phase: "queued",
          message: "Queued",
          attempt: 0,
          createdAt: "2026-09-24T00:00:00Z",
          updatedAt: "2026-09-24T00:00:00Z",
        },
      };
    },
  });
  const request = {
    idempotencyKey: "select-handler",
    expectedRevision: 0,
    handlerId: "update-plan",
    selection: { kind: "node" as const, nodeId: "update" },
    objective: "Improve release notes",
    runtimeAdapter: "claude-code" as const,
  };
  expect((await actions.start("owner", request)).proposalId).toBe("unit-proposal");
  expect(context).toMatchObject({
    handler: { id: "update-plan" },
    selected: { id: "update", kind: "script" },
  });
  expect(
    (await actions.start("owner", { ...request, selection: { kind: "handler" } })).proposalId,
  ).toBe("unit-proposal");
  expect(context).toMatchObject({ handler: { id: "update-plan" }, selection: { kind: "handler" } });
  await expect(
    actions.start("owner", { ...request, handlerId: undefined, selection: { kind: "handler" } }),
  ).rejects.toThrow("Choose a local handler");
  await expect(actions.start("owner", { ...request, handlerId: "missing" })).rejects.toThrow(
    "no longer present",
  );
});

// These are local transaction tests. They intentionally do not claim provider or harness acceptance.
function activationFixture() {
  const { db, store } = fixture();
  const document = root();
  document.primitives.runtime = {
    execution: {
      contextId: "checkout",
      providerInstanceId: "provider",
      runtimeMode: "approval-required",
    },
    inputs: {},
  };
  store.createWorkflowDraft({ workflowId: "owner", executable: document, actor });
  const coordinator = createWorkflowPrimitivesCoordinator({
    db,
    store: createWorkflowPrimitivesStore({ db }),
    ownerId: "host",
    launcher: { validateSnapshot: () => undefined },
  } as unknown as Parameters<typeof createWorkflowPrimitivesCoordinator>[0]);
  let failure = false;
  let blocked = false;
  let undone = 0;
  let duringActivation: (() => void) | undefined;
  const preparation = {
    issues: () => (blocked ? [{ message: "Register the provider webhook first." }] : []),
    disableTriggers: () => undefined,
    activateTriggers: async () => {
      duringActivation?.();
      if (failure) throw new Error("provider permission denied");
    },
    enableTriggers: () => () => {
      undone += 1;
    },
  } as unknown as WorkflowPreparation;
  const activatePreparedWorkflow = createPreparedWorkflowActivation({
    preparation,
    coordinator,
    deployments: {
      preflight: async () => undefined,
    } as unknown as WorkflowPrimitiveDeploymentActions,
  });
  const actions = createWorkflowActions({
    store,
    assertLocalWritable: () => undefined,
    procedures: [],
    activatePreparedWorkflow,
  });
  return {
    db,
    store,
    coordinator,
    actions,
    activate: () =>
      actions.activateStandaloneWorkflow(
        "owner",
        { expectedRevision: 0, expectedLayoutRevision: 0 },
        actor,
      ),
    setFailure: (value: boolean) => {
      failure = value;
    },
    setBlocked: () => {
      blocked = true;
    },
    during: (callback: () => void) => {
      duringActivation = callback;
    },
    undone: () => undone,
  };
}

test("one Activate enables the exact persistent runtime; failed provider setup remains inactive and retries reuse its version", async () => {
  const f = activationFixture();
  f.setFailure(true);
  await expect(f.activate()).rejects.toThrow("permission denied");
  expect(f.store.getWorkflow("owner")?.activeVersion).toBeUndefined();
  expect(f.coordinator.listDeployments("owner")).toEqual([]);
  expect(f.store.listWorkflowVersions("owner")).toHaveLength(1);
  f.setFailure(false);
  const result = await f.activate();
  expect(result.version.version).toBe(1);
  expect(f.store.getWorkflow("owner")?.activeVersion).toBe(1);
  expect(f.coordinator.listDeployments("owner")).toMatchObject([
    { version: 1, enabled: true, digest: result.version.digest },
  ]);
  await f.activate();
  expect(f.coordinator.listDeployments("owner")).toHaveLength(1);
});

test("unprepared registration never publishes or enables a persistent workflow", async () => {
  const f = activationFixture();
  f.setBlocked();
  await expect(f.activate()).rejects.toThrow("Register the provider webhook");
  expect(f.store.listWorkflowVersions("owner")).toHaveLength(0);
  expect(f.coordinator.listDeployments("owner")).toHaveLength(0);
});

test("activation rolls back runtime installation and reception when version selection fails", async () => {
  const f = activationFixture();
  f.db.exec(
    "CREATE TRIGGER reject_active BEFORE UPDATE OF active_version ON workflow_records BEGIN SELECT RAISE(ABORT, 'selection failed'); END",
  );
  await expect(f.activate()).rejects.toThrow("selection failed");
  expect(f.store.getWorkflow("owner")?.activeVersion).toBeUndefined();
  expect(f.coordinator.listDeployments("owner")).toEqual([]);
  expect(f.db.prepare("SELECT count(*) AS n FROM workflow_primitive_definitions").get()).toEqual({
    n: 0,
  });
  expect(f.undone()).toBe(1);
  f.db.exec("DROP TRIGGER reject_active");
  await f.activate();
  expect(f.coordinator.listDeployments("owner")[0]?.enabled).toBe(true);
});

test("a draft edited during external activation cannot silently select a different runtime", async () => {
  const f = activationFixture();
  f.during(() =>
    f.store.mutateWorkflowDraft({
      workflowId: "owner",
      expectedRevision: 0,
      expectedLayoutRevision: 0,
      idempotencyKey: "edit",
      actor,
      mutations: [
        {
          type: "replace_step_v5",
          stepId: "plan",
          step: { ...root().steps[0], title: "Changed while activating" },
        },
      ],
    }),
  );
  await expect(f.activate()).rejects.toThrow();
  expect(f.store.getWorkflow("owner")?.activeVersion).toBeUndefined();
  expect(f.coordinator.listDeployments("owner")).toHaveLength(0);
  expect(f.undone()).toBe(1);
});
