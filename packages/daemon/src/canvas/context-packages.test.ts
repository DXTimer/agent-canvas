import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { stableId } from "../system/ids";
import {
  buildContextPackage,
  getContextPackage,
  resolveContextScope,
  resolvePresentationSourceRevisionId,
} from "./context-packages";
import { createGraphManager } from "./graph-manager";

function fixtureDb() {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  sqlite
    .prepare("INSERT INTO canvases (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)")
    .run("canvas-1", "Test canvas", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
  const graph = createGraphManager(sqlite);
  graph.createWorkspace({
    id: "workspace-1",
    title: "Launch workspace",
    objective: "Ship the first AI-native canvas slice.",
    instructions: "Prefer explicit graph changes.",
    permissions: { canWriteGraph: true },
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  for (const object of [
    { id: "task-1", kind: "task" as const, content: { body: "Draft implementation plan." } },
    { id: "source-1", kind: "source" as const, content: { summary: "Architecture notes" } },
    { id: "task-2", kind: "task" as const, content: { body: "Review proposal." } },
    { id: "outside-1", kind: "data" as const, content: { body: "Outside context." } },
  ]) {
    graph.createObject({
      id: object.id,
      kind: object.kind,
      content: object.content,
      createdBy: "test",
      timestamp: "2026-01-01T00:00:00.000Z",
    });
  }
  graph.addToWorkspace({
    workspaceId: "workspace-1",
    objectId: "task-1",
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  graph.addToWorkspace({
    workspaceId: "workspace-1",
    objectId: "source-1",
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  graph.createRelation({
    id: "rel-task-source",
    sourceObjectId: "task-1",
    targetObjectId: "source-1",
    kind: "references",
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  graph.createRelation({
    id: "rel-task-outside",
    sourceObjectId: "task-1",
    targetObjectId: "outside-1",
    kind: "references",
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  return sqlite;
}

function provenanceFixtureDb() {
  const db = fixtureDb();
  const graph = createGraphManager(db);
  for (const object of [
    { id: "seed-1", kind: "source" as const, content: { summary: "Seed research" } },
    { id: "derived-1", kind: "artifact" as const, content: { body: "Derived artifact" } },
    { id: "branch-child", kind: "task" as const, content: { body: "Branch child" } },
    {
      id: "branch-grandchild",
      kind: "artifact" as const,
      content: { body: "Branch grandchild" },
    },
    { id: "unrelated-provenance", kind: "artifact" as const, content: { body: "Unrelated" } },
  ]) {
    graph.createObject({
      id: object.id,
      kind: object.kind,
      content: object.content,
      createdBy: "test",
      timestamp: "2026-01-01T00:00:00.000Z",
    });
  }
  for (const relation of [
    {
      id: "rel-seed-derived",
      sourceObjectId: "seed-1",
      targetObjectId: "derived-1",
      kind: "derived_from" as const,
    },
    {
      id: "rel-derived-task",
      sourceObjectId: "derived-1",
      targetObjectId: "task-1",
      kind: "produced" as const,
    },
    {
      id: "rel-task-branch-child",
      sourceObjectId: "task-1",
      targetObjectId: "branch-child",
      kind: "produced" as const,
    },
    {
      id: "rel-branch-child-grandchild",
      sourceObjectId: "branch-child",
      targetObjectId: "branch-grandchild",
      kind: "derived_from" as const,
    },
    {
      id: "rel-unrelated-provenance",
      sourceObjectId: "unrelated-provenance",
      targetObjectId: "outside-1",
      kind: "produced" as const,
    },
  ]) {
    graph.createRelation({
      ...relation,
      createdBy: "test",
      timestamp: "2026-01-01T00:00:00.000Z",
    });
  }
  return db;
}

test("context scope discovers workspace from explicit membership", () => {
  const db = fixtureDb();

  const scope = resolveContextScope(db, { selectedObjectIds: ["task-1"] });

  expect(scope.kind).toBe("workspace");
  expect(scope.workspaceId).toBe("workspace-1");
  expect(scope.selectedObjectIds).toEqual(["task-1"]);
  expect(scope.candidateRelatedObjectIds).toEqual(["outside-1", "source-1"]);
  expect(scope.excludedObjectIds).toEqual(["outside-1"]);
  expect(scope.kind).not.toBe("whole_canvas");
});

test("selected object scope stays on the selected node unless extras are explicit", () => {
  const db = fixtureDb();

  const scope = resolveContextScope(db, {
    selectedObjectIds: ["task-1"],
    scopeKind: "selected_object",
  });
  const record = buildContextPackage(db, {
    id: "context-package-selected",
    objective: "Inspect one node.",
    scope,
    timestamp: "2026-01-01T00:10:00.000Z",
  });

  expect(scope.kind).toBe("selected_object");
  expect(scope.relationIds).toEqual([]);
  expect(scope.excludedObjectIds).toEqual(["outside-1", "source-1"]);
  expect(record.includedObjects.map((object) => object.id)).toEqual(["task-1"]);
  expect(record.relationSummary).toEqual([]);
});

test("context scope includes direct neighbors only when requested", () => {
  const db = fixtureDb();

  const scope = resolveContextScope(db, {
    selectedObjectIds: ["task-1"],
    scopeKind: "direct_neighbors",
    explicitExtraObjectIds: ["task-2"],
  });

  expect(scope.kind).toBe("direct_neighbors");
  expect(scope.workspaceId).toBe("workspace-1");
  expect(scope.explicitExtraObjectIds).toEqual(["task-2"]);
  expect(scope.excludedObjectIds).toEqual([]);
  expect(scope.relationIds).toEqual(["rel-task-outside", "rel-task-source"]);
});

test("selected subgraph scope keeps only relations fully inside the selected set", () => {
  const db = fixtureDb();

  const scope = resolveContextScope(db, {
    selectedObjectIds: ["task-1", "source-1"],
    scopeKind: "selected_subgraph",
  });
  const record = buildContextPackage(db, {
    id: "context-package-subgraph",
    objective: "Inspect selected nodes.",
    scope,
    timestamp: "2026-01-01T00:10:00.000Z",
  });

  expect(scope.relationIds).toEqual(["rel-task-source"]);
  expect(record.includedObjects.map((object) => object.id)).toEqual(["source-1", "task-1"]);
  expect(record.relationSummary.map((relation) => relation.id)).toEqual(["rel-task-source"]);
});

test("provenance chain scope follows produced and derived_from relations in both directions", () => {
  const db = provenanceFixtureDb();

  const scope = resolveContextScope(db, {
    selectedObjectIds: ["task-1"],
    scopeKind: "provenance_chain",
  });
  const record = buildContextPackage(db, {
    id: "context-package-chain",
    objective: "Explain provenance.",
    scope,
    timestamp: "2026-01-01T00:10:00.000Z",
  });

  expect(scope.relationIds).toEqual([
    "rel-branch-child-grandchild",
    "rel-derived-task",
    "rel-seed-derived",
    "rel-task-branch-child",
  ]);
  expect(record.includedObjects.map((object) => object.id)).toEqual([
    "branch-child",
    "branch-grandchild",
    "derived-1",
    "seed-1",
    "task-1",
  ]);
});

test("branch scope follows produced and derived_from relations forward from the selection", () => {
  const db = provenanceFixtureDb();

  const scope = resolveContextScope(db, {
    selectedObjectIds: ["task-1"],
    scopeKind: "branch",
  });
  const record = buildContextPackage(db, {
    id: "context-package-branch",
    objective: "Inspect downstream branch.",
    scope,
    timestamp: "2026-01-01T00:10:00.000Z",
  });

  expect(scope.relationIds).toEqual(["rel-branch-child-grandchild", "rel-task-branch-child"]);
  expect(record.includedObjects.map((object) => object.id)).toEqual([
    "branch-child",
    "branch-grandchild",
    "task-1",
  ]);
});

test("context package output is deterministic and inspectable", () => {
  const db = fixtureDb();
  const scope = resolveContextScope(db, { selectedObjectIds: ["task-1"] });

  const record = buildContextPackage(db, {
    id: "context-package-1",
    objective: "Find the next implementation step.",
    scope,
    tokenBudget: 1,
    timestamp: "2026-01-01T00:10:00.000Z",
  });

  expect(record.workspace).toEqual({
    id: "workspace-1",
    title: "Launch workspace",
    objective: "Ship the first AI-native canvas slice.",
    instructions: "Prefer explicit graph changes.",
  });
  expect(record.selectedObjects.map((object) => object.id)).toEqual(["task-1"]);
  expect(record.includedObjects.map((object) => object.id)).toEqual([
    "source-1",
    "task-1",
    "workspace-1",
  ]);
  expect(record.relationSummary.map((relation) => relation.id)).toEqual([
    stableId("workspace:workspace-1:contains:task-1"),
    stableId("workspace:workspace-1:contains:source-1"),
    "rel-task-source",
  ]);
  expect(record.excludedObjects).toEqual([
    { id: "outside-1", reason: "Related to the selection but outside the resolved scope." },
  ]);
  const omitted = record.includedObjects.filter((object) => !object.content);
  expect(omitted.length).toBeGreaterThan(0);
  expect(omitted.every((object) => Boolean(object.omissionReason))).toBe(true);
  expect(omitted.every((object) => object.retrievalHandle === undefined)).toBe(true);
  expect(getContextPackage(db, "context-package-1")).toEqual(record);
});

test("whole-canvas scope includes every visibly presented object and their relations", () => {
  const db = fixtureDb();
  const graph = createGraphManager(db);
  for (const [id, objectId] of [
    ["task-presentation", "task-1"],
    ["outside-presentation", "outside-1"],
  ] as const) {
    graph.createPresentation({
      id,
      canvasId: "canvas-1",
      objectId,
      kind: "card",
      x: 0,
      y: 0,
      width: 100,
      height: 80,
      createdBy: "test",
      timestamp: "2026-01-01T00:00:00.000Z",
    });
  }

  const scope = resolveContextScope(db, {
    canvasId: "canvas-1",
    selectedObjectIds: ["task-1"],
    scopeKind: "whole_canvas",
  });
  const record = buildContextPackage(db, {
    id: "context-package-whole-canvas",
    objective: "Inspect the canvas.",
    scope,
    timestamp: "2026-01-01T00:10:00.000Z",
  });

  expect(scope.canvasId).toBe("canvas-1");
  expect(record.includedObjects.map((object) => object.id)).toEqual(["outside-1", "task-1"]);
  expect(record.relationSummary.map((relation) => relation.id)).toEqual(["rel-task-outside"]);
});

test("whole-canvas scope rejects missing canvas identity", () => {
  const db = fixtureDb();
  expect(() =>
    resolveContextScope(db, { selectedObjectIds: ["task-1"], scopeKind: "whole_canvas" }),
  ).toThrow("requires a canvas id");
});

test("context scope retains only presentations that belong to selected objects", () => {
  const db = fixtureDb();
  const graph = createGraphManager(db);
  for (const [id, objectId] of [
    ["selected-presentation", "task-1"],
    ["other-presentation", "task-2"],
  ] as const) {
    graph.createPresentation({
      id,
      canvasId: "canvas-1",
      objectId,
      kind: "card",
      x: 0,
      y: 0,
      width: 100,
      height: 80,
      createdBy: "test",
      timestamp: "2026-01-01T00:00:00.000Z",
    });
  }
  const scope = resolveContextScope(db, {
    selectedObjectIds: ["task-1"],
    selectedPresentationIds: ["selected-presentation", "other-presentation", "missing"],
    scopeKind: "selected_object",
  });
  expect(scope.selectedPresentationIds).toEqual(["selected-presentation"]);
});

test("presentation revision policy resolves exact pinned revisions and follows current by default", () => {
  expect(resolvePresentationSourceRevisionId("revision-2", undefined)).toBe("revision-2");
  expect(
    resolvePresentationSourceRevisionId("revision-2", {
      sourceRevisionPolicy: "follow_current",
      pinnedSourceRevisionId: "revision-1",
    }),
  ).toBe("revision-2");
  expect(
    resolvePresentationSourceRevisionId("revision-2", {
      sourceRevisionPolicy: "pinned",
      pinnedSourceRevisionId: "revision-1",
    }),
  ).toBe("revision-1");
  expect(() =>
    resolvePresentationSourceRevisionId("revision-2", {
      sourceRevisionPolicy: "pinned",
    }),
  ).toThrow("requires an exact revision id");
});

test("saved image edit documents stay private while the flattened PNG enters AI context", () => {
  const db = fixtureDb();
  const graph = createGraphManager(db);
  const timestamp = "2026-01-01T00:00:00.000Z";
  db.prepare(
    `INSERT INTO source_items (
       id, connection_id, external_id, kind, title, current_revision_id,
       state, first_seen_at, last_seen_at
     ) VALUES (?, ?, ?, 'image', ?, ?, 'ready_on_main', ?, ?)`,
  ).run(
    "managed-image",
    "uploads",
    "upload:managed-image",
    "Edited image",
    "edited-revision",
    timestamp,
    timestamp,
  );
  db.prepare(
    `INSERT INTO source_revisions (
       id, source_item_id, metadata_json, content_manifest_json, content_hash,
       trust_level, sensitivity, captured_at
     ) VALUES (?, ?, '{}', '[]', ?, 'user', 'internal', ?)`,
  ).run("edited-revision", "managed-image", "flattened-hash", timestamp);
  db.prepare(
    `INSERT INTO source_revision_resources (
       id, source_revision_id, blob_sha256, role, file_name,
       declared_media_type, detected_media_type, size_bytes, ordinal,
       availability, created_at
     ) VALUES (?, ?, ?, 'primary', 'edited.png', 'image/png', 'image/png', 4, 0,
       'managed', ?)`,
  ).run("flattened-resource", "edited-revision", "flattened-blob", timestamp);
  db.prepare(
    `INSERT INTO source_image_edits (
       source_revision_id, source_item_id, parent_revision_id, save_mode,
       document_base_revision_id, base_resource_id, flattened_resource_id,
       edit_document_blob_sha256, edit_document_media_type,
       edit_document_schema_version, editor_version, actor_kind, actor_id,
       correlation_id, created_at
     ) VALUES (?, ?, ?, 'update_source', ?, ?, ?, ?,
       'application/vnd.agent-canvas.image-edit+json', 1, 'test-1', 'user', 'test',
       'correlation-1', ?)`,
  ).run(
    "edited-revision",
    "managed-image",
    "base-revision",
    "base-revision",
    "base-resource",
    "flattened-resource",
    "private-edit-document-blob",
    timestamp,
  );
  graph.createObject({
    id: "managed-image-object",
    kind: "source",
    title: "Edited image",
    referencedRecordKind: "source_item",
    referencedRecordId: "managed-image",
    content: { type: "image" },
    createdBy: "test",
    timestamp,
  });
  graph.createPresentation({
    id: "managed-image-presentation",
    canvasId: "canvas-1",
    objectId: "managed-image-object",
    kind: "card",
    x: 0,
    y: 0,
    width: 200,
    height: 120,
    createdBy: "test",
    timestamp,
  });
  const scope = resolveContextScope(db, {
    canvasId: "canvas-1",
    selectedObjectIds: ["managed-image-object"],
    selectedPresentationIds: ["managed-image-presentation"],
    scopeKind: "selected_object",
  });
  const record = buildContextPackage(db, {
    id: "context-package-image-edit",
    objective: "Inspect the edited image.",
    scope,
    timestamp: "2026-01-01T00:10:00.000Z",
  });
  const blobs = db
    .prepare(
      "SELECT blob_sha256 FROM context_package_resources WHERE context_package_id = ? ORDER BY blob_sha256",
    )
    .all(record.id)
    .map((row) => String((row as { blob_sha256: unknown }).blob_sha256));

  expect(blobs).toEqual(["flattened-blob"]);
  expect(blobs).not.toContain("private-edit-document-blob");
});
