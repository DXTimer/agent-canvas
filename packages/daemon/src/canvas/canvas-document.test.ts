import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { MutateCanvasDocumentRequest } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { getCanvasDocument, mutateCanvasDocument } from "./canvas-document";
import { createGraphManager } from "./graph-manager";

const timestamp = "2026-07-27T00:00:00.000Z";

function testDatabase() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.prepare(
    "INSERT INTO canvases (id, title, created_at, updated_at, revision) VALUES (?, ?, ?, ?, 0)",
  ).run("canvas-1", "Canvas", timestamp, timestamp);
  return db;
}

function initialDocumentMutation(
  overrides: Partial<MutateCanvasDocumentRequest> = {},
): MutateCanvasDocumentRequest {
  return {
    canvasId: "canvas-1",
    expectedRevision: 0,
    idempotencyKey: "create-initial-document",
    mutations: [
      {
        type: "createObject",
        object: {
          id: "object-1",
          kind: "task",
          title: "First",
          status: "active",
        },
      },
      {
        type: "createObject",
        object: {
          id: "object-2",
          kind: "report",
          title: "Second",
          status: "active",
        },
      },
      {
        type: "createPresentation",
        presentation: {
          id: "presentation-1",
          canvasId: "canvas-1",
          objectId: "object-1",
          kind: "card",
          shapeType: "agent-canvas-card",
          x: 10,
          y: 20,
          width: 260,
          height: 160,
          rotation: 0,
          stackingIndex: "a1",
          status: "visible",
        },
      },
      {
        type: "createPresentation",
        presentation: {
          id: "presentation-2",
          canvasId: "canvas-1",
          objectId: "object-2",
          kind: "card",
          shapeType: "agent-canvas-card",
          x: 400,
          y: 20,
          width: 260,
          height: 160,
          rotation: 0,
          stackingIndex: "a2",
          status: "visible",
        },
      },
      {
        type: "createRelation",
        relation: {
          id: "relation-1",
          sourceObjectId: "object-1",
          targetObjectId: "object-2",
          kind: "depends_on",
          status: "confirmed",
          origin: "user",
        },
      },
      {
        type: "createEdgePresentation",
        edgePresentation: {
          id: "edge-1",
          canvasId: "canvas-1",
          relationId: "relation-1",
          sourcePresentationId: "presentation-1",
          targetPresentationId: "presentation-2",
          port: "blue",
          style: "dashed",
          routing: "elbow",
          arrowProps: {
            start: { x: 1, y: 0.5 },
            end: { x: 0, y: 0.5 },
          },
          status: "visible",
        },
      },
    ],
    ...overrides,
  };
}

describe("canonical canvas documents", () => {
  test("applies a revisioned graph mutation atomically and returns stable edge presentations", () => {
    const db = testDatabase();
    const response = mutateCanvasDocument(db, "canvas-1", initialDocumentMutation(), timestamp);

    expect(response.document.revision).toBe(1);
    expect(response.document.objects.map((object) => object.id)).toEqual(["object-1", "object-2"]);
    expect(response.document.presentations.map((presentation) => presentation.id)).toEqual([
      "presentation-1",
      "presentation-2",
    ]);
    expect(response.document.edgePresentations).toEqual([
      expect.objectContaining({
        id: "edge-1",
        relationId: "relation-1",
        sourcePresentationId: "presentation-1",
        targetPresentationId: "presentation-2",
        style: "dashed",
        routing: "elbow",
      }),
    ]);
  });

  test("replays idempotency keys before checking a now-stale revision", () => {
    const db = testDatabase();
    const request = initialDocumentMutation();
    const first = mutateCanvasDocument(db, "canvas-1", request, timestamp);
    const replay = mutateCanvasDocument(db, "canvas-1", request, timestamp);

    expect(first.replayed).toBeFalse();
    expect(replay.replayed).toBeTrue();
    expect(replay.document.revision).toBe(1);
    expect(getCanvasDocument(db, "canvas-1").revision).toBe(1);
  });

  test("rejects reuse of an idempotency key for a different mutation", () => {
    const db = testDatabase();
    const request = initialDocumentMutation();
    mutateCanvasDocument(db, "canvas-1", request, timestamp);

    expect(() =>
      mutateCanvasDocument(
        db,
        "canvas-1",
        {
          ...request,
          mutations: [{ type: "deletePresentation", id: "presentation-1" }],
        },
        timestamp,
      ),
    ).toThrow("idempotency key was reused");
    expect(getCanvasDocument(db, "canvas-1").presentations).toHaveLength(2);
  });

  test("rejects stale revisions without applying any part of the mutation", () => {
    const db = testDatabase();
    mutateCanvasDocument(db, "canvas-1", initialDocumentMutation(), timestamp);

    expect(() =>
      mutateCanvasDocument(
        db,
        "canvas-1",
        {
          canvasId: "canvas-1",
          expectedRevision: 0,
          idempotencyKey: "stale-change",
          mutations: [{ type: "deletePresentation", id: "presentation-1" }],
        },
        timestamp,
      ),
    ).toThrow("revision conflict");
    expect(getCanvasDocument(db, "canvas-1").presentations).toHaveLength(2);
    expect(getCanvasDocument(db, "canvas-1").revision).toBe(1);
  });

  test("rolls back earlier operations when a later operation is invalid", () => {
    const db = testDatabase();
    mutateCanvasDocument(db, "canvas-1", initialDocumentMutation(), timestamp);

    expect(() =>
      mutateCanvasDocument(
        db,
        "canvas-1",
        {
          canvasId: "canvas-1",
          expectedRevision: 1,
          idempotencyKey: "invalid-batch",
          mutations: [
            {
              type: "updatePresentation",
              id: "presentation-1",
              patch: { x: 900 },
            },
            {
              type: "createEdgePresentation",
              edgePresentation: {
                id: "bad-edge",
                canvasId: "canvas-1",
                relationId: "missing-relation",
                sourcePresentationId: "presentation-1",
                targetPresentationId: "presentation-2",
                port: "green",
                style: "solid",
                routing: "arc",
                status: "visible",
              },
            },
          ],
        },
        timestamp,
      ),
    ).toThrow("Unknown relation");

    const document = getCanvasDocument(db, "canvas-1");
    expect(
      document.presentations.find((presentation) => presentation.id === "presentation-1")?.x,
    ).toBe(10);
    expect(document.revision).toBe(1);
  });

  test("pin-current resolves the source revision inside the daemon mutation", () => {
    const db = testDatabase();
    mutateCanvasDocument(db, "canvas-1", initialDocumentMutation(), timestamp);
    db.prepare(
      `INSERT INTO source_items (
         id, connection_id, external_id, kind, title, current_revision_id,
         state, first_seen_at, last_seen_at
       ) VALUES (?, ?, ?, 'file', ?, ?, 'ready_on_main', ?, ?)`,
    ).run(
      "source-item-1",
      "uploads",
      "upload-1",
      "Roadmap",
      "revision-current",
      timestamp,
      timestamp,
    );
    for (const [id, summary, contentHash] of [
      ["revision-projected", "Projected summary", "projected-hash"],
      ["revision-current", "Current summary", "current-hash"],
    ] as const) {
      db.prepare(
        `INSERT INTO source_revisions (
           id, source_item_id, metadata_json, content_manifest_json, content_hash,
           trust_level, sensitivity, captured_at
         ) VALUES (?, 'source-item-1', ?, '[]', ?, 'user', 'internal', ?)`,
      ).run(
        id,
        JSON.stringify({ summary, fileName: `${id}.md`, mediaType: "text/markdown" }),
        contentHash,
        timestamp,
      );
    }
    const graph = createGraphManager(db);
    graph.updateObject({
      id: "object-1",
      referencedRecordKind: "source_item",
      referencedRecordId: "source-item-1",
      metadata: { sourceItemId: "source-item-1", sourceRevisionId: "revision-projected" },
      timestamp,
    });
    graph.updatePresentation({
      id: "presentation-1",
      metadata: {
        sourceRevisionPolicy: "follow_current",
        sourceRevisionId: "revision-projected",
      },
      timestamp,
    });

    const result = mutateCanvasDocument(
      db,
      "canvas-1",
      {
        canvasId: "canvas-1",
        expectedRevision: 1,
        idempotencyKey: "pin-current-source",
        mutations: [
          {
            type: "updatePresentation",
            id: "presentation-1",
            patch: {
              metadata: {
                sourceRevisionPolicy: "pinned",
                sourceRevisionId: "revision-projected",
                pinCurrentSourceRevision: true,
              },
            },
          },
        ],
      },
      timestamp,
    );

    const metadata = result.document.presentations.find(
      (presentation) => presentation.id === "presentation-1",
    )?.metadata;
    expect(metadata).toMatchObject({
      sourceRevisionPolicy: "pinned",
      sourceRevisionId: "revision-projected",
      pinnedSourceRevisionId: "revision-current",
      pinnedSourceSummary: "Current summary",
      pinnedSourceContentHash: "current-hash",
      pinnedSourceFileName: "revision-current.md",
      pinnedSourceMediaType: "text/markdown",
    });
    expect(metadata?.pinCurrentSourceRevision).toBeUndefined();
  });

  test("deleting a presentation removes attached edge presentations but preserves objects", () => {
    const db = testDatabase();
    mutateCanvasDocument(db, "canvas-1", initialDocumentMutation(), timestamp);
    mutateCanvasDocument(
      db,
      "canvas-1",
      {
        canvasId: "canvas-1",
        expectedRevision: 1,
        idempotencyKey: "delete-presentation",
        mutations: [{ type: "deletePresentation", id: "presentation-1" }],
      },
      timestamp,
    );

    const document = getCanvasDocument(db, "canvas-1");
    expect(document.presentations.map((presentation) => presentation.id)).toEqual([
      "presentation-2",
    ]);
    expect(document.edgePresentations).toEqual([]);
    expect(createGraphManager(db).getObject("object-1")).toBeDefined();

    initializeDaemonDatabase(db);
    expect(getCanvasDocument(db, "canvas-1").edgePresentations).toEqual([]);
  });

  test("archiving a relation through an update also archives its visual edges", () => {
    const db = testDatabase();
    mutateCanvasDocument(db, "canvas-1", initialDocumentMutation(), timestamp);

    const result = mutateCanvasDocument(
      db,
      "canvas-1",
      {
        canvasId: "canvas-1",
        expectedRevision: 1,
        idempotencyKey: "archive-relation-update",
        mutations: [
          {
            type: "updateRelation",
            id: "relation-1",
            patch: { status: "archived" },
          },
        ],
      },
      timestamp,
    );

    expect(result.document.relations).toEqual([]);
    expect(result.document.edgePresentations).toEqual([]);
    expect(createGraphManager(db).getEdgePresentation("edge-1")?.status).toBe("archived");
  });

  test("relation endpoint updates cannot escape the current canvas", () => {
    const db = testDatabase();
    mutateCanvasDocument(db, "canvas-1", initialDocumentMutation(), timestamp);

    expect(() =>
      mutateCanvasDocument(
        db,
        "canvas-1",
        {
          canvasId: "canvas-1",
          expectedRevision: 1,
          idempotencyKey: "cross-canvas-endpoint",
          mutations: [
            {
              type: "createObject",
              object: {
                id: "unpresented-object",
                kind: "task",
                title: "Not on this canvas",
                status: "active",
              },
            },
            {
              type: "updateRelation",
              id: "relation-1",
              patch: { targetObjectId: "unpresented-object" },
            },
          ],
        },
        timestamp,
      ),
    ).toThrow("Unknown object on canvas-1");

    expect(createGraphManager(db).getObject("unpresented-object")).toBeUndefined();
    expect(createGraphManager(db).getRelation("relation-1")?.targetObjectId).toBe("object-2");
  });
});
