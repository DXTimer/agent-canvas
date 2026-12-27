import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { createContentStore } from "../external-data/content-store";
import { createContentBearingBackup } from "./content-archive";
import { createBackupActions } from "./actions";
import { createWorkflowScriptRuntime } from "../workflow/script-runtime";
import { createWorkflowPrimitivesStore } from "../workflow/primitives-store";
import { createWorkflowStore } from "../workflow/store";
import type { WorkflowExecutableDocumentV5 } from "@agent-canvas/shared";

const roots: string[] = [];
const passphrase = "correct horse battery staple";

test("handler sources, library provenance, check receipts and fixture bytes survive restore without executing", async () => {
  const source = await fixture("authoring-content", { seed: false });
  const runtime = createWorkflowScriptRuntime({
    db: source.db,
    blobs: source.contentStore,
    dataDir: source.root,
    now: source.now,
  });
  const script = await runtime.publish("authoring", "production bytes");
  const harness = await runtime.publish("authoring", "fixture harness bytes");
  const fixtures = [
    { name: "events.json", reference: await runtime.publish("authoring", '{"events":[1,2,3]}') },
  ];
  const check = {
    script,
    harness,
    fixtures,
    environment: { id: "isolated", version: 1 },
    cases: ["example"],
  };
  const ports = [
    { id: "events", schema: { type: "array" }, required: true },
    { id: "workflowContext", schema: { type: "object" }, required: true },
  ];
  const outputs = [{ id: "workflowResult", schema: { type: "object" }, required: true }];
  const base: WorkflowExecutableDocumentV5 = {
    documentSchemaVersion: 5,
    title: "Portable handler",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: ports,
    outputs,
    steps: [
      {
        id: "update",
        title: "Update",
        kind: "script",
        dependsOn: [],
        dependencyJoin: { kind: "all" },
        inputPorts: ports,
        outputPorts: outputs,
        script: { kind: "asset", reference: script },
        environment: { id: "runtime", version: 1 },
        authority: { mode: "read_only" },
      },
    ],
    dataBindings: [
      ...ports.map((port) => ({
        id: port.id,
        source: { kind: "workflow_input" as const, inputId: port.id },
        target: { kind: "step_input" as const, stepId: "update", inputId: port.id },
      })),
      {
        id: "result",
        source: { kind: "step_output", stepId: "update", outputId: "workflowResult" },
        availability: { kind: "always" },
        target: { kind: "workflow_output", outputId: "workflowResult" },
      },
    ],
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
    scriptChecks: [check],
  };
  const root: WorkflowExecutableDocumentV5 = {
    ...base,
    inputs: [],
    outputs: [],
    dataBindings: [],
    localHandlers: [{ id: "planner", title: "Planner", document: base }],
    primitives: { ...base.primitives, events: [{ type: "changed", schema: { type: "object" } }] },
    steps: [
      {
        id: "plan",
        title: "Plan",
        kind: "event_loop",
        inputPorts: [],
        outputPorts: [],
        dependsOn: [],
        dependencyJoin: { kind: "all" },
        handlers: ["changed", "workflow.state.changed"].map((eventType) => ({
          eventType,
          eventsInputId: "events",
          target: { kind: "local" as const, id: "planner" },
        })),
        completion: { kind: "approval" },
        batchSize: 20,
        handlerBudget: { timeoutMs: 30000, maxChildRuns: 10 },
      },
    ],
  };
  const store = createWorkflowStore({
    db: source.db,
    controlRuntimeSupported: true,
    branchJoinRuntimeSupported: true,
  });
  const actor = { kind: "human" as const, id: "backup-test" };
  store.createWorkflowDraft({ workflowId: "portable-authoring", executable: root, actor });
  store.activateWorkflowDraft({
    workflowId: "portable-authoring",
    expectedRevision: 0,
    expectedLayoutRevision: 0,
    actor,
    preflightIssues: [],
  });
  const published = store.publishWorkflowHandler({
    workflowId: "portable-authoring",
    handlerId: "planner",
    title: "Planner",
    expectedRevision: 0,
    expectedLayoutRevision: 0,
    expectedLibraryVersion: 0,
    idempotencyKey: "publish",
    actor,
  });
  store.activateWorkflowDraft({
    workflowId: "portable-authoring",
    expectedRevision: published.draft.revision,
    expectedLayoutRevision: published.draft.layoutRevision,
    actor,
    preflightIssues: [],
  });
  source.db
    .prepare(
      "INSERT INTO workflow_script_checks(id,scope_id,request_digest,request_json,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)",
    )
    .run(
      "pending-check",
      "portable-authoring",
      "sha256:pending",
      JSON.stringify({ check, contract: { outputPorts: outputs } }),
      "running",
      source.now(),
      source.now(),
    );
  const archivePath = join(source.root, "authoring.acb");
  const writer = createContentBearingBackup({
    ...source,
    stagingRoot: join(source.root, "staging"),
    exportMetadata: source.actions.exportBackup,
    importMetadata: (bundle, mode, beforeCommit) =>
      source.actions.importBackupAtomically({ bundle, mode }, beforeCommit),
  });
  await writer.exportArchive({ archivePath, passphrase });
  const destination = await fixture("authoring-restored", { seed: false });
  const reader = createContentBearingBackup({
    ...destination,
    stagingRoot: join(destination.root, "staging"),
    exportMetadata: destination.actions.exportBackup,
    importMetadata: (bundle, mode, beforeCommit) =>
      destination.actions.importBackupAtomically({ bundle, mode }, beforeCommit),
  });
  await reader.restoreArchive({ archivePath, passphrase });
  await reader.restoreArchive({ archivePath, passphrase });
  const restored = createWorkflowStore({
    db: destination.db,
    controlRuntimeSupported: true,
    branchJoinRuntimeSupported: true,
  });
  expect(restored.getWorkflowVersionSource("portable-authoring", 1)).toEqual(root);
  expect(restored.getWorkflowVersionSource("portable-authoring", 2)).toEqual(
    published.draft.executable,
  );
  expect(restored.listOwnedHandlers("portable-authoring")).toEqual(
    store.listOwnedHandlers("portable-authoring"),
  );
  expect(restored.listHandlerLibraryVersions()).toEqual(store.listHandlerLibraryVersions());
  expect(
    destination.db
      .prepare("SELECT status FROM workflow_script_checks WHERE id='pending-check'")
      .get(),
  ).toEqual({ status: "blocked" });
  expect(
    destination.db.prepare("SELECT COUNT(*) AS n FROM workflow_script_executions").get(),
  ).toEqual({ n: 0 });
  const restoredScripts = createWorkflowScriptRuntime({
    db: destination.db,
    blobs: destination.contentStore,
    dataDir: destination.root,
    now: destination.now,
  });
  for (const reference of [script, harness, fixtures[0]!.reference])
    expect(await restoredScripts.readScript(reference)).toEqual(
      await runtime.readScript(reference),
    );
  const malformed = source.actions.exportBackup();
  malformed.tables.workflow_handler_library_versions![0]!.digest = "sha256:wrong";
  expect(() => destination.actions.importBackup({ bundle: malformed })).toThrow("digest");
});

test("workflow script bytes, streamed logs and immutable plan revisions survive a content archive", async () => {
  const source = await fixture("workflow-content", { seed: false });
  const now = () => new Date().toISOString();
  const scripts = createWorkflowScriptRuntime({
    db: source.db,
    blobs: source.contentStore,
    dataDir: source.root,
    now,
  });
  scripts.publishEnvironment({
    id: "bun",
    version: 1,
    runtime: "bun",
    execution: { kind: "host", executable: process.execPath, version: Bun.version },
    dependencies: { kind: "none" },
    network: "allow",
    timeoutMs: 10000,
    maxOutputBytes: 65536,
  });
  const script = await scripts.publish(
    "portable",
    "console.log('durable script log'); await Bun.write(process.env.WORKFLOW_OUTPUT_PATH, JSON.stringify({value:42}));",
  );
  expect(
    (
      await scripts.execute({
        id: "portable-execution",
        attemptFence: "fence",
        script,
        environment: { id: "bun", version: 1 },
        inputs: {},
      })
    ).status,
  ).toBe("succeeded");
  const store = createWorkflowPrimitivesStore({ db: source.db, now });
  store.install(
    "portable",
    1,
    {
      state: [],
      events: [{ type: "changed", schema: { type: "object" } }],
      schedules: [],
      admission: { kind: "start_or_signal", maxPendingEvents: 100 },
    },
    true,
  );
  const runId = store.deliver({
    workflowId: "portable",
    key: "repo",
    eventId: "1",
    type: "changed",
    payload: {},
  }).runId!;
  const blob = await source.contentStore.putBytes(
    new TextEncoder().encode("Release plan revision 1"),
    "text/plain",
  );
  store.publishArtifact({
    runId,
    name: "plan",
    expectedRevision: 0,
    digest: `sha256:${blob.sha256}`,
    blobDigest: blob.sha256,
    mediaType: "text/plain",
  });
  const archivePath = join(source.root, "workflow.acb");
  const writer = createContentBearingBackup({
    ...source,
    stagingRoot: join(source.root, "staging"),
    exportMetadata: source.actions.exportBackup,
    importMetadata: (bundle, mode, beforeCommit) =>
      source.actions.importBackupAtomically({ bundle, mode }, beforeCommit),
  });
  const exported = await writer.exportArchive({ archivePath, passphrase });
  const kinds = exported.manifest.blobs.flatMap((blob) =>
    blob.owningReferences.map((reference) => reference.kind),
  );
  expect(kinds).toContain("workflow_script");
  expect(kinds).toContain("workflow_script_log");
  expect(kinds).toContain("workflow_artifact");
  const destination = await fixture("workflow-restored", { seed: false });
  const reader = createContentBearingBackup({
    ...destination,
    stagingRoot: join(destination.root, "staging"),
    exportMetadata: destination.actions.exportBackup,
    importMetadata: (bundle, mode, beforeCommit) =>
      destination.actions.importBackupAtomically({ bundle, mode }, beforeCommit),
  });
  await reader.restoreArchive({ archivePath, passphrase });
  await reader.restoreArchive({ archivePath, passphrase });
  const restored = createWorkflowScriptRuntime({
    db: destination.db,
    blobs: destination.contentStore,
    dataDir: destination.root,
    now,
  });
  expect((await restored.readScript(script)).toString()).toContain("durable script log");
  expect(restored.listLogs("portable-execution")).toEqual(scripts.listLogs("portable-execution"));
  expect((await restored.readBlob(blob.sha256)).toString()).toBe("Release plan revision 1");
  expect(createWorkflowPrimitivesStore({ db: destination.db, now }).getInstance(runId)?.phase).toBe(
    "paused",
  );
});

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("streams an authenticated byte-complete archive and restores into a clean content store", async () => {
  const source = await fixture("source");
  source.db.exec(`
    INSERT INTO content_holds (id, blob_sha256, holder_kind, holder_id, reason, durability, expires_at, created_at) VALUES
      ('portable-user', '${source.primary.sha256}', 'user', 'user-1', 'retain', 'durable', NULL, '2026-07-29T00:00:00.000Z'),
      ('portable-run', '${source.primary.sha256}', 'agent_run', 'run-1', 'retained run', 'durable', NULL, '2026-07-29T00:00:00.000Z'),
      ('transient-transfer', '${source.primary.sha256}', 'transfer', 'transfer-secret', 'transient', 'lease', '2026-08-01T00:00:00.000Z', '2026-07-29T00:00:00.000Z');
  `);
  const archivePath = join(source.root, "backups", "portable.acb");
  const backup = createContentBearingBackup({
    ...source,
    stagingRoot: join(source.root, "staging"),
    exportMetadata: source.actions.exportBackup,
    importMetadata: (bundle, mode, beforeCommit) =>
      source.actions.importBackupAtomically({ bundle, mode }, beforeCommit),
  });
  const exported = await backup.exportArchive({ archivePath, passphrase });
  expect(exported.manifest).toMatchObject({
    complete: true,
    physicalBytes: source.primary.sizeBytes + source.derived.sizeBytes,
    logicalBytes: source.primary.sizeBytes * 4 + source.derived.sizeBytes,
  });
  expect(exported.manifest.blobs).toHaveLength(2);
  expect(exported.manifest.blobs.map((blob) => blob.sha256)).toEqual(
    [...exported.manifest.blobs.map((blob) => blob.sha256)].sort(),
  );
  expect(exported.manifest.dedupSavingsBytes).toBe(source.primary.sizeBytes * 3);
  expect(exported.manifest.portableHolds.map((hold) => hold.holderKind)).toEqual([
    "agent_run",
    "user",
  ]);
  expect(JSON.stringify(exported.manifest)).not.toContain("transfer-secret");
  expect(source.db.prepare("SELECT count(*) AS count FROM content_holds").get()).toEqual({
    count: 3,
  });

  const destination = await fixture("destination", { seed: false });
  const restore = createContentBearingBackup({
    ...destination,
    stagingRoot: join(destination.root, "staging"),
    exportMetadata: destination.actions.exportBackup,
    importMetadata: (bundle, mode, beforeCommit) =>
      destination.actions.importBackupAtomically({ bundle, mode }, beforeCommit),
  });
  const restored = await restore.restoreArchive({ archivePath, passphrase });
  expect(restored).toMatchObject({ mode: "merge", restoredBlobCount: 2, reusedBlobCount: 0 });
  expect(await destination.contentStore.verify(source.primary.sha256)).toBe(true);
  expect(await destination.contentStore.verify(source.derived.sha256)).toBe(true);
  expect(
    destination.db
      .prepare("SELECT media_type FROM content_blobs WHERE sha256 = ?")
      .get(source.primary.sha256),
  ).toEqual({ media_type: "text/plain" });
  expect(
    destination.db.prepare("SELECT count(*) AS count FROM source_revision_resources").get(),
  ).toEqual({ count: 2 });
  expect(
    destination.db.prepare("SELECT count(*) AS count FROM source_derived_resources").get(),
  ).toEqual({ count: 1 });
  expect(
    destination.db
      .prepare("SELECT holder_kind, holder_id FROM content_holds ORDER BY holder_kind")
      .all(),
  ).toEqual([
    { holder_kind: "agent_run", holder_id: "run-1" },
    { holder_kind: "user", holder_id: "user-1" },
  ]);

  const repeat = await restore.restoreArchive({ archivePath, passphrase });
  expect(repeat).toMatchObject({ restoredBlobCount: 0, reusedBlobCount: 2 });
});

test("backs up and restores private saved-image edit documents as durable blob references", async () => {
  const source = await fixture("image-edit-source");
  const editDocument = await source.contentStore.putBytes(
    new TextEncoder().encode('{"schemaVersion":1}'),
    "application/vnd.agent-canvas.image-edit+json",
  );
  source.db
    .prepare(
      `INSERT INTO source_image_edits (
         source_revision_id, source_item_id, parent_revision_id, save_mode,
         document_base_revision_id, base_resource_id, flattened_resource_id,
         edit_document_blob_sha256, edit_document_media_type,
         edit_document_schema_version, editor_version, actor_kind, actor_id,
         correlation_id, created_at
       ) VALUES (
         'revision', 'item', 'revision', 'update_source', 'revision', 'resource',
         'resource', ?, 'application/vnd.agent-canvas.image-edit+json', 1,
         'editor/1', 'user', 'backup-test', 'edit-correlation', ?
       )`,
    )
    .run(editDocument.sha256, source.now());
  const archivePath = join(source.root, "image-edit.acb");
  const writer = createContentBearingBackup({
    ...source,
    stagingRoot: join(source.root, "image-edit-staging"),
    exportMetadata: source.actions.exportBackup,
    importMetadata: (bundle, mode, beforeCommit) =>
      source.actions.importBackupAtomically({ bundle, mode }, beforeCommit),
  });
  const exported = await writer.exportArchive({ archivePath, passphrase });
  expect(exported.manifest.blobs).toContainEqual(
    expect.objectContaining({
      sha256: editDocument.sha256,
      owningReferences: [{ kind: "image_edit_document", id: "revision" }],
      requiredBy: ["editable_document"],
    }),
  );

  const destination = await fixture("image-edit-destination", { seed: false });
  const reader = createContentBearingBackup({
    ...destination,
    stagingRoot: join(destination.root, "image-edit-staging"),
    exportMetadata: destination.actions.exportBackup,
    importMetadata: (bundle, mode, beforeCommit) =>
      destination.actions.importBackupAtomically({ bundle, mode }, beforeCommit),
  });
  await reader.restoreArchive({ archivePath, passphrase });
  expect(await destination.contentStore.verify(editDocument.sha256)).toBe(true);
  expect(
    destination.db
      .prepare(
        "SELECT edit_document_blob_sha256 FROM source_image_edits WHERE source_revision_id = 'revision'",
      )
      .get(),
  ).toEqual({ edit_document_blob_sha256: editDocument.sha256 });
});

test("rejects wrong passphrases, ciphertext tampering, missing required bytes, and unapproved clean restore", async () => {
  const source = await fixture("source");
  const archivePath = join(source.root, "portable.acb");
  const backup = createContentBearingBackup({
    ...source,
    stagingRoot: join(source.root, "staging"),
    exportMetadata: source.actions.exportBackup,
    importMetadata: (bundle, mode, beforeCommit) =>
      source.actions.importBackupAtomically({ bundle, mode }, beforeCommit),
  });
  await backup.exportArchive({ archivePath, passphrase });
  const destination = await fixture("destination", { seed: false });
  const restore = createContentBearingBackup({
    ...destination,
    stagingRoot: join(destination.root, "staging"),
    exportMetadata: destination.actions.exportBackup,
    importMetadata: (bundle, mode, beforeCommit) =>
      destination.actions.importBackupAtomically({ bundle, mode }, beforeCommit),
  });
  await expect(
    restore.restoreArchive({ archivePath, passphrase: "wrong passphrase" }),
  ).rejects.toThrow("authentication failed");
  await expect(restore.restoreArchive({ archivePath, passphrase, mode: "clean" })).rejects.toThrow(
    "explicit metadata replacement",
  );

  const tamperedPath = join(source.root, "tampered.acb");
  const tampered = Buffer.from(await readFile(archivePath));
  tampered[Math.floor(tampered.length / 2)]! ^= 0x01;
  await writeFile(tamperedPath, tampered);
  await expect(restore.restoreArchive({ archivePath: tamperedPath, passphrase })).rejects.toThrow(
    "authentication failed",
  );

  await rm(source.contentStore.blobPath(source.primary.sha256));
  await expect(
    backup.exportArchive({ archivePath: join(source.root, "missing.acb"), passphrase }),
  ).rejects.toThrow("incomplete");
});

test("uses the exported metadata closure, releases partial backup holds, and installs bytes before clean metadata replacement", async () => {
  const source = await fixture("source");
  source.db
    .prepare(
      "INSERT INTO source_items (id, connection_id, external_id, kind, title, current_revision_id, state, first_seen_at, last_seen_at, deleted_at) VALUES ('reference-item', 'uploads', 'reference-only', 'file', 'reference.txt', 'reference-revision', 'host_bound', ?, ?, NULL)",
    )
    .run(source.now(), source.now());
  source.db
    .prepare(
      "INSERT INTO source_revisions (id, source_item_id, external_revision, source_updated_at, metadata_json, content_manifest_json, content_hash, trust_level, sensitivity, captured_at) VALUES ('reference-revision', 'reference-item', '1', NULL, '{}', '[]', 'reference-manifest', 'user', 'internal', ?)",
    )
    .run(source.now());
  source.db
    .prepare(
      "INSERT INTO source_revision_resources (id, source_revision_id, blob_sha256, role, file_name, relative_path, declared_media_type, detected_media_type, size_bytes, ordinal, availability, created_at) VALUES ('reference-resource', 'reference-revision', NULL, 'primary', 'reference.txt', NULL, 'text/plain', 'text/plain', 12, 0, 'connector_host_only', ?)",
    )
    .run(source.now());
  const narrowMetadata = source.actions.exportBackup();
  narrowMetadata.tables.source_derivations = [];
  narrowMetadata.tables.source_derived_resources = [];
  const narrow = createContentBearingBackup({
    ...source,
    stagingRoot: join(source.root, "narrow-staging"),
    exportMetadata: () => narrowMetadata,
    importMetadata: (bundle, mode, beforeCommit) =>
      source.actions.importBackupAtomically({ bundle, mode }, beforeCommit),
  });
  const narrowArchive = await narrow.exportArchive({
    archivePath: join(source.root, "narrow.acb"),
    passphrase,
  });
  expect(narrowArchive.manifest.blobs).toHaveLength(1);
  expect(narrowArchive.manifest.logicalBytes).toBe(source.primary.sizeBytes * 2);

  source.db.exec(`
    CREATE TRIGGER abort_second_backup_hold
    BEFORE INSERT ON content_holds
    WHEN NEW.holder_kind = 'backup' AND NEW.blob_sha256 = '${source.derived.sha256}'
    BEGIN SELECT RAISE(ABORT, 'hold injection'); END;
  `);
  const complete = createContentBearingBackup({
    ...source,
    stagingRoot: join(source.root, "complete-staging"),
    exportMetadata: source.actions.exportBackup,
    importMetadata: (bundle, mode, beforeCommit) =>
      source.actions.importBackupAtomically({ bundle, mode }, beforeCommit),
  });
  await expect(
    complete.exportArchive({ archivePath: join(source.root, "partial-hold.acb"), passphrase }),
  ).rejects.toThrow("hold injection");
  expect(source.db.prepare("SELECT count(*) AS count FROM content_holds").get()).toEqual({
    count: 0,
  });

  const destination = await fixture("destination", { seed: false });
  let sourceBlobVisibleDuringClear = false;
  const clean = createContentBearingBackup({
    ...destination,
    stagingRoot: join(destination.root, "clean-staging"),
    exportMetadata: destination.actions.exportBackup,
    importMetadata: (bundle, mode, beforeCommit) =>
      destination.actions.importBackupAtomically({ bundle, mode }, beforeCommit),
    replaceMetadata: (bundle, beforeCommit) => {
      sourceBlobVisibleDuringClear = Boolean(
        destination.db
          .prepare("SELECT 1 FROM content_blobs WHERE sha256 = ?")
          .get(source.primary.sha256),
      );
      return destination.actions.replacePortableState(bundle, beforeCommit);
    },
  });
  const archive = await narrow.exportArchive({
    archivePath: join(source.root, "clean.acb"),
    passphrase,
  });
  await clean.restoreArchive({ archivePath: archive.archivePath, passphrase, mode: "clean" });
  expect(sourceBlobVisibleDuringClear).toBe(true);
  expect(await destination.contentStore.verify(source.primary.sha256)).toBe(true);
  expect(
    destination.db
      .prepare(
        "SELECT state FROM content_replicas WHERE blob_sha256 = ? AND location_id = 'destination-host'",
      )
      .get(source.primary.sha256),
  ).toEqual({ state: "ready" });
  expect(destination.db.prepare("SELECT state FROM source_items WHERE id = 'item'").get()).toEqual({
    state: "ready_on_main",
  });
  expect(
    destination.db.prepare("SELECT state FROM source_items WHERE id = 'reference-item'").get(),
  ).toEqual({ state: "missing" });
});

test("clean restore rolls the previous portable state back when metadata import fails", async () => {
  const source = await fixture("rollback-source");
  const destination = await fixture("rollback-destination");
  source.db
    .prepare(
      "INSERT INTO content_holds (id, blob_sha256, holder_kind, holder_id, reason, durability, expires_at, created_at) VALUES ('source-portable-hold', ?, 'user', 'shared-user', 'shared-retention', 'durable', NULL, ?)",
    )
    .run(source.primary.sha256, source.now());
  const sharedDestinationBlob = await destination.contentStore.putBytes(
    new TextEncoder().encode("primary-rollback-source"),
    "text/plain",
  );
  expect(sharedDestinationBlob.sha256).toBe(source.primary.sha256);
  destination.db
    .prepare(
      "INSERT INTO content_holds (id, blob_sha256, holder_kind, holder_id, reason, durability, expires_at, created_at) VALUES ('destination-preexisting-hold', ?, 'user', 'shared-user', 'shared-retention', 'durable', NULL, ?)",
    )
    .run(source.primary.sha256, destination.now());
  const archiveWriter = createContentBearingBackup({
    ...source,
    stagingRoot: join(source.root, "rollback-export-staging"),
    exportMetadata: source.actions.exportBackup,
    importMetadata: (bundle, mode, beforeCommit) =>
      source.actions.importBackupAtomically({ bundle, mode }, beforeCommit),
  });
  const archive = await archiveWriter.exportArchive({
    archivePath: join(source.root, "rollback.acb"),
    passphrase,
  });
  const restore = createContentBearingBackup({
    ...destination,
    stagingRoot: join(destination.root, "rollback-restore-staging"),
    exportMetadata: destination.actions.exportBackup,
    importMetadata: (bundle, mode, beforeCommit) =>
      destination.actions.importBackupAtomically({ bundle, mode }, beforeCommit),
    replaceMetadata: (bundle, beforeCommit) =>
      destination.actions.replacePortableState(bundle, () => {
        beforeCommit();
        throw new Error("injected metadata import failure");
      }),
  });

  await expect(
    restore.restoreArchive({ archivePath: archive.archivePath, passphrase, mode: "clean" }),
  ).rejects.toThrow("injected metadata import failure");

  expect(destination.db.prepare("SELECT title FROM source_items WHERE id = 'item'").get()).toEqual({
    title: "file.txt",
  });
  expect(await destination.contentStore.verify(destination.primary.sha256)).toBe(true);
  expect(
    destination.db
      .prepare("SELECT 1 FROM content_blobs WHERE sha256 = ?")
      .get(source.primary.sha256),
  ).not.toBeNull();
  expect(
    destination.db
      .prepare(
        "SELECT holder_id, reason FROM content_holds WHERE blob_sha256 = ? AND holder_kind = 'user'",
      )
      .get(source.primary.sha256),
  ).toEqual({ holder_id: "shared-user", reason: "shared-retention" });
});

test("merge restore rolls metadata back when post-import availability reconciliation fails", async () => {
  const source = await fixture("atomic-merge-source");
  const archivePath = join(source.root, "atomic-merge.acb");
  const writer = createContentBearingBackup({
    ...source,
    stagingRoot: join(source.root, "atomic-merge-export"),
    exportMetadata: source.actions.exportBackup,
    importMetadata: (bundle, mode, beforeCommit) =>
      source.actions.importBackupAtomically({ bundle, mode }, beforeCommit),
  });
  await writer.exportArchive({ archivePath, passphrase });

  const destination = await fixture("atomic-merge-destination", { seed: false });
  destination.db.exec(`
    CREATE TRIGGER fail_restore_availability
    BEFORE UPDATE OF state ON source_items
    WHEN NEW.id = 'item'
    BEGIN SELECT RAISE(ABORT, 'availability injection'); END;
  `);
  const reader = createContentBearingBackup({
    ...destination,
    stagingRoot: join(destination.root, "atomic-merge-restore"),
    exportMetadata: destination.actions.exportBackup,
    importMetadata: (bundle, mode, beforeCommit) =>
      destination.actions.importBackupAtomically({ bundle, mode }, beforeCommit),
  });

  await expect(reader.restoreArchive({ archivePath, passphrase })).rejects.toThrow(
    "availability injection",
  );
  expect(destination.db.prepare("SELECT 1 FROM source_items WHERE id = 'item'").get()).toBeNull();
  expect(
    destination.db
      .prepare("SELECT 1 FROM content_blobs WHERE sha256 = ?")
      .get(source.primary.sha256),
  ).toBeNull();
});

test("failed restore cleanup preserves a newly referenced installed blob", async () => {
  const source = await fixture("cleanup-reference-source");
  const archivePath = join(source.root, "cleanup-reference.acb");
  const writer = createContentBearingBackup({
    ...source,
    stagingRoot: join(source.root, "cleanup-reference-export"),
    exportMetadata: source.actions.exportBackup,
    importMetadata: (bundle, mode, beforeCommit) =>
      source.actions.importBackupAtomically({ bundle, mode }, beforeCommit),
  });
  await writer.exportArchive({ archivePath, passphrase });

  const destination = await fixture("cleanup-reference-destination", { seed: false });
  const reader = createContentBearingBackup({
    ...destination,
    stagingRoot: join(destination.root, "cleanup-reference-restore"),
    exportMetadata: destination.actions.exportBackup,
    importMetadata: () => {
      destination.db
        .prepare(
          "INSERT INTO data_connections (id, kind, label, connector_host_id, non_secret_config_json, credential_binding_ref, sync_policy_json, status, last_checked_at, created_at, updated_at) VALUES ('concurrent', 'uploads', 'Concurrent', 'main', '{}', NULL, '{}', 'active', NULL, ?, ?)",
        )
        .run(destination.now(), destination.now());
      destination.db
        .prepare(
          "INSERT INTO source_items (id, connection_id, external_id, kind, title, current_revision_id, state, first_seen_at, last_seen_at, deleted_at) VALUES ('concurrent-item', 'concurrent', 'concurrent', 'file', 'concurrent.txt', 'concurrent-revision', 'ready_on_main', ?, ?, NULL)",
        )
        .run(destination.now(), destination.now());
      destination.db
        .prepare(
          "INSERT INTO source_revisions (id, source_item_id, external_revision, source_updated_at, metadata_json, content_manifest_json, content_hash, trust_level, sensitivity, captured_at) VALUES ('concurrent-revision', 'concurrent-item', '1', NULL, '{}', '[]', 'concurrent', 'user', 'internal', ?)",
        )
        .run(destination.now());
      destination.db
        .prepare(
          "INSERT INTO source_revision_resources (id, source_revision_id, blob_sha256, role, file_name, relative_path, declared_media_type, detected_media_type, size_bytes, ordinal, availability, created_at) VALUES ('concurrent-resource', 'concurrent-revision', ?, 'primary', 'concurrent.txt', NULL, 'text/plain', 'text/plain', ?, 0, 'managed', ?)",
        )
        .run(source.primary.sha256, source.primary.sizeBytes, destination.now());
      throw new Error("concurrent reference injection");
    },
  });

  await expect(reader.restoreArchive({ archivePath, passphrase })).rejects.toThrow(
    "concurrent reference injection",
  );
  expect(await destination.contentStore.verify(source.primary.sha256)).toBe(true);
  expect(
    destination.db
      .prepare("SELECT blob_sha256 FROM source_revision_resources WHERE id = 'concurrent-resource'")
      .get(),
  ).toEqual({ blob_sha256: source.primary.sha256 });
});

test("durable portable holds root the byte closure while cache derivatives stay reconstructible", async () => {
  const source = await fixture("closure");
  const held = await source.contentStore.putBytes(
    new TextEncoder().encode("held-after-source-purge"),
    "application/octet-stream",
  );
  const cache = await source.contentStore.putBytes(
    new TextEncoder().encode("reconstructible-cache"),
    "text/plain",
  );
  source.db
    .prepare(
      "INSERT INTO content_holds (id, blob_sha256, holder_kind, holder_id, reason, durability, expires_at, created_at) VALUES ('held-orphan', ?, 'user', 'legal-retention', 'retain after purge', 'durable', NULL, ?)",
    )
    .run(held.sha256, source.now());
  source.db
    .prepare(
      "INSERT INTO source_derivations (id, source_revision_id, processor, processor_version, configuration_hash, input_manifest_hash, state, durability, started_at, finished_at, error_code, created_at, updated_at) VALUES ('cache-derivation', 'revision', 'preview', '1', 'cache-config', 'cache-input', 'completed', 'cache', NULL, ?, NULL, ?, ?)",
    )
    .run(source.now(), source.now(), source.now());
  source.db
    .prepare(
      "INSERT INTO source_derived_resources (id, source_derivation_id, blob_sha256, role, media_type, file_name, size_bytes, ordinal, created_at) VALUES ('cache-resource', 'cache-derivation', ?, 'preview', 'text/plain', 'cache.txt', ?, 0, ?)",
    )
    .run(cache.sha256, cache.sizeBytes, source.now());

  const archivePath = join(source.root, "closure.acb");
  const writer = createContentBearingBackup({
    ...source,
    stagingRoot: join(source.root, "closure-export"),
    exportMetadata: source.actions.exportBackup,
    importMetadata: (bundle, mode, beforeCommit) =>
      source.actions.importBackupAtomically({ bundle, mode }, beforeCommit),
  });
  const exported = await writer.exportArchive({ archivePath, passphrase });
  expect(exported.manifest.blobs.find((blob) => blob.sha256 === held.sha256)).toMatchObject({
    requiredBy: ["portable_hold"],
    sensitivity: "restricted",
    owningReferences: [
      {
        kind: "content_hold",
        id: "user:legal-retention:retain after purge",
      },
    ],
  });
  expect(exported.manifest.blobs.some((blob) => blob.sha256 === cache.sha256)).toBe(false);
  expect(exported.manifest.omittedCacheDerivatives).toEqual([
    {
      derivationId: "cache-derivation",
      sourceRevisionId: "revision",
      processor: "preview",
      processorVersion: "1",
      configurationHash: "cache-config",
      inputManifestHash: "cache-input",
      originalBlobSha256: source.primary.sha256,
    },
  ]);

  const destination = await fixture("closure-destination", { seed: false });
  const reader = createContentBearingBackup({
    ...destination,
    stagingRoot: join(destination.root, "closure-restore"),
    exportMetadata: destination.actions.exportBackup,
    importMetadata: (bundle, mode, beforeCommit) =>
      destination.actions.importBackupAtomically({ bundle, mode }, beforeCommit),
  });
  await reader.restoreArchive({ archivePath, passphrase });
  expect(await destination.contentStore.verify(held.sha256)).toBe(true);
  expect(
    destination.db
      .prepare("SELECT holder_id FROM content_holds WHERE blob_sha256 = ?")
      .get(held.sha256),
  ).toEqual({ holder_id: "legal-retention" });
  expect(
    destination.db.prepare("SELECT 1 FROM content_blobs WHERE sha256 = ?").get(cache.sha256),
  ).toBeNull();
  expect(
    destination.db
      .prepare(
        "SELECT state, processor, processor_version, configuration_hash FROM source_derivations WHERE id = 'cache-derivation'",
      )
      .get(),
  ).toEqual({
    state: "queued",
    processor: "preview",
    processor_version: "1",
    configuration_hash: "cache-config",
  });
});

test("merge restore rejects a colliding immutable source revision", async () => {
  const source = await fixture("collision-source");
  const destination = await fixture("collision-destination");
  destination.db
    .prepare(
      "UPDATE source_revisions SET content_hash = 'destination-manifest' WHERE id = 'revision'",
    )
    .run();
  const archivePath = join(source.root, "collision.acb");
  const writer = createContentBearingBackup({
    ...source,
    stagingRoot: join(source.root, "collision-export"),
    exportMetadata: source.actions.exportBackup,
    importMetadata: (bundle, mode, beforeCommit) =>
      source.actions.importBackupAtomically({ bundle, mode }, beforeCommit),
  });
  await writer.exportArchive({ archivePath, passphrase });
  const reader = createContentBearingBackup({
    ...destination,
    stagingRoot: join(destination.root, "collision-restore"),
    exportMetadata: destination.actions.exportBackup,
    importMetadata: (bundle, mode, beforeCommit) =>
      destination.actions.importBackupAtomically({ bundle, mode }, beforeCommit),
  });

  await expect(reader.restoreArchive({ archivePath, passphrase })).rejects.toThrow(
    "identity collision in source_revisions",
  );
  expect(
    destination.db.prepare("SELECT content_hash FROM source_revisions WHERE id = 'revision'").get(),
  ).toEqual({ content_hash: "destination-manifest" });
});

test("startup reconciliation removes only abandoned restore plaintext work roots", async () => {
  const destination = await fixture("staging-reconcile", { seed: false });
  const stagingRoot = join(destination.root, "restore-staging");
  const abandoned = join(stagingRoot, `restore-${"a".repeat(24)}`);
  const unrelated = join(stagingRoot, "export-in-progress");
  const external = join(destination.root, "must-survive");
  const linked = join(stagingRoot, `restore-${"b".repeat(24)}`);
  await mkdir(abandoned, { recursive: true });
  await writeFile(join(abandoned, "payload.bin"), "decrypted secret");
  await mkdir(unrelated, { recursive: true });
  await writeFile(join(unrelated, "state"), "keep");
  await mkdir(external, { recursive: true });
  await writeFile(join(external, "state"), "keep");
  await symlink(external, linked);
  const restore = createContentBearingBackup({
    ...destination,
    stagingRoot,
    exportMetadata: destination.actions.exportBackup,
    importMetadata: (bundle, mode, beforeCommit) =>
      destination.actions.importBackupAtomically({ bundle, mode }, beforeCommit),
  });

  expect(await restore.reconcileStaging()).toEqual({ removed: 1, removedSymlinks: 1 });
  expect(await Bun.file(join(abandoned, "payload.bin")).exists()).toBe(false);
  expect(await Bun.file(join(unrelated, "state")).text()).toBe("keep");
  expect(await Bun.file(join(external, "state")).text()).toBe("keep");
});

async function fixture(name: string, { seed = true }: { seed?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), `agent-canvas-content-backup-${name}-`));
  roots.push(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  let tick = 0;
  const now = () => `2026-07-29T00:00:${String(tick++).padStart(2, "0")}.000Z`;
  const contentStore = createContentStore({
    db,
    rootDir: join(root, "content"),
    locationId: "main",
    now,
  });
  const actions = createBackupActions({
    db,
    localHostId: `${name}-host`,
    daemonVersion: "test",
    now,
    assertLocalWritable: () => undefined,
  });
  const primary = await contentStore.putBytes(
    new TextEncoder().encode(`primary-${name}`),
    "text/plain",
  );
  const derived = await contentStore.putBytes(
    new TextEncoder().encode(`derived-${name}`),
    "text/plain",
  );
  if (seed) {
    db.prepare(
      "INSERT INTO data_connections (id, kind, label, connector_host_id, non_secret_config_json, credential_binding_ref, sync_policy_json, status, last_checked_at, created_at, updated_at) VALUES ('uploads', 'uploads', 'Uploads', 'main', '{}', NULL, '{}', 'active', NULL, ?, ?)",
    ).run(now(), now());
    db.prepare(
      "INSERT INTO source_items (id, connection_id, external_id, kind, title, current_revision_id, state, first_seen_at, last_seen_at, deleted_at) VALUES ('item', 'uploads', 'upload-1', 'file', 'file.txt', 'revision', 'ready_on_main', ?, ?, NULL)",
    ).run(now(), now());
    db.prepare(
      "INSERT INTO source_revisions (id, source_item_id, external_revision, source_updated_at, metadata_json, content_manifest_json, content_hash, trust_level, sensitivity, captured_at) VALUES ('revision', 'item', '1', NULL, '{}', '[]', 'manifest', 'user', 'internal', ?)",
    ).run(now());
    db.prepare(
      "INSERT INTO source_revision_resources (id, source_revision_id, blob_sha256, role, file_name, relative_path, declared_media_type, detected_media_type, size_bytes, ordinal, availability, created_at) VALUES ('resource', 'revision', ?, 'primary', 'file.txt', NULL, 'text/plain', 'text/plain', ?, 0, 'managed', ?)",
    ).run(primary.sha256, primary.sizeBytes, now());
    db.prepare(
      "INSERT INTO source_revision_resources (id, source_revision_id, blob_sha256, role, file_name, relative_path, declared_media_type, detected_media_type, size_bytes, ordinal, availability, created_at) VALUES ('resource-duplicate', 'revision', ?, 'attachment', 'copy.txt', NULL, 'text/plain', 'text/plain', ?, 1, 'managed', ?)",
    ).run(primary.sha256, primary.sizeBytes, now());
    db.prepare(
      "INSERT INTO source_derivations (id, source_revision_id, processor, processor_version, configuration_hash, input_manifest_hash, state, durability, started_at, finished_at, error_code, created_at, updated_at) VALUES ('derivation', 'revision', 'text', '1', 'config', 'input', 'completed', 'durable', NULL, ?, NULL, ?, ?)",
    ).run(now(), now(), now());
    db.prepare(
      "INSERT INTO source_derived_resources (id, source_derivation_id, blob_sha256, role, media_type, file_name, size_bytes, ordinal, created_at) VALUES ('derived-resource', 'derivation', ?, 'extracted_text', 'text/plain', 'file.txt', ?, 0, ?)",
    ).run(derived.sha256, derived.sizeBytes, now());
  }
  return { root, db, now, contentStore, actions, primary, derived };
}
