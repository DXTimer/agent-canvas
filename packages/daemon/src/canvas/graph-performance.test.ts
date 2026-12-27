import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { listCanvasLinks, listCanvasNodes } from "./canvas-store-queries";
import { buildContextPackage, resolveContextScope } from "./context-packages";

const objectCount = 8_000;
const relationCount = 20_000;
const visiblePresentationCount = 600;

test("D13 graph fixture keeps common canvas and context paths bounded", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  seedD13Fixture(db);

  const canvasStart = performance.now();
  const nodes = listCanvasNodes(db).filter((node) => node.canvasId === "canvas-1");
  const links = listCanvasLinks(db, "canvas-1");
  const canvasMs = performance.now() - canvasStart;

  const contextStart = performance.now();
  const scope = resolveContextScope(db, { selectedObjectIds: ["object-0001"] });
  const contextPackage = buildContextPackage(db, {
    id: "context-package-d13",
    objective: "Inspect a naturally-grown large graph.",
    scope,
    timestamp: "2026-01-01T00:10:00.000Z",
  });
  const contextMs = performance.now() - contextStart;

  expect(nodes.length).toBe(visiblePresentationCount);
  expect(links.length).toBeGreaterThan(500);
  expect(scope.workspaceId).toBe("workspace-1");
  expect(contextPackage.includedObjects.length).toBeGreaterThan(500);
  expect(canvasMs).toBeLessThan(5_000);
  expect(contextMs).toBeLessThan(5_000);
});

function seedD13Fixture(db: Database) {
  db.prepare("INSERT INTO canvases (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
    "canvas-1",
    "D13 fixture",
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:00.000Z",
  );
  db.prepare(
    `
    INSERT INTO objects (
      id,
      kind,
      title,
      content_json,
      metadata_json,
      status,
      created_by,
      created_at,
      updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  ).run(
    "workspace-1",
    "workspace",
    "D13 workspace",
    JSON.stringify({ objective: "Large graph fixture" }),
    null,
    "active",
    "test",
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:00.000Z",
  );
  db.prepare(
    `
    INSERT INTO workspaces (
      id,
      title,
      objective,
      status,
      created_at,
      updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?)
  `,
  ).run(
    "workspace-1",
    "D13 workspace",
    "Large graph fixture",
    "active",
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:00.000Z",
  );

  const insertObject = db.prepare(
    `
    INSERT INTO objects (
      id,
      kind,
      title,
      content_json,
      metadata_json,
      status,
      created_by,
      created_at,
      updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  );
  for (let index = 0; index < objectCount; index += 1) {
    insertObject.run(
      objectId(index),
      index % 11 === 0 ? "source" : "task",
      `Fixture object ${index}`,
      JSON.stringify({
        summary: `Fixture object ${index}`,
        body: `Large graph object ${index}`,
      }),
      null,
      "active",
      "test",
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
    );
  }

  const insertRelation = db.prepare(
    `
    INSERT INTO relations (
      id,
      source_object_id,
      target_object_id,
      kind,
      status,
      origin,
      created_by,
      created_at,
      updated_at,
      rationale,
      metadata_json
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  );
  for (let index = 0; index < 520; index += 1) {
    insertRelation.run(
      `membership-${index}`,
      "workspace-1",
      objectId(index),
      "contains",
      "confirmed",
      "user",
      "test",
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
      null,
      null,
    );
  }
  for (let index = 520; index < relationCount; index += 1) {
    insertRelation.run(
      `relation-${index}`,
      objectId(index % objectCount),
      objectId((index * 17 + 23) % objectCount),
      index % 7 === 0 ? "derived_from" : "references",
      "confirmed",
      index % 5 === 0 ? "agent" : "user",
      "test",
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
      null,
      index < 1_200 ? JSON.stringify({ legacyPort: index % 2 === 0 ? "green" : "blue" }) : null,
    );
  }

  const insertPresentation = db.prepare(
    `
    INSERT INTO presentations (
      id,
      canvas_id,
      object_id,
      kind,
      x,
      y,
      width,
      height,
      title,
      color,
      metadata_json,
      status,
      created_by,
      created_at,
      updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  );
  insertPresentation.run(
    "workspace-frame-1",
    "canvas-1",
    "workspace-1",
    "frame",
    0,
    0,
    6_000,
    4_000,
    "D13 workspace",
    "#9bbef0",
    null,
    "visible",
    "test",
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:00.000Z",
  );
  for (let index = 0; index < visiblePresentationCount; index += 1) {
    insertPresentation.run(
      `presentation-${index}`,
      "canvas-1",
      objectId(index),
      "card",
      80 + (index % 30) * 190,
      80 + Math.floor(index / 30) * 150,
      160,
      112,
      null,
      null,
      null,
      "visible",
      "test",
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
    );
  }
  db.exec(`
    INSERT INTO edge_presentations (
      id,
      canvas_id,
      relation_id,
      source_presentation_id,
      target_presentation_id,
      port,
      style,
      routing,
      status,
      created_by,
      created_at,
      updated_at
    )
    SELECT
      'edge:' || relation.id || ':' || target.id || ':' || source.id,
      source.canvas_id,
      relation.id,
      target.id,
      source.id,
      COALESCE(json_extract(relation.metadata_json, '$.legacyPort'), 'green'),
      'solid',
      'arc',
      'visible',
      'test',
      relation.created_at,
      relation.updated_at
    FROM relations relation
    INNER JOIN presentations source
      ON source.object_id = relation.source_object_id
    INNER JOIN presentations target
      ON target.object_id = relation.target_object_id
      AND target.canvas_id = source.canvas_id;
  `);
}

function objectId(index: number) {
  return `object-${String(index).padStart(4, "0")}`;
}
