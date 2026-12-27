import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { saveCanvasGraph } from "./canvas-graph-persistence";
import { listCanvasFrames, listCanvasLinks } from "./canvas-store-queries";
import { createGraphManager, GraphMutationError } from "./graph-manager";
import { listCanvasNodes } from "./canvas-store-queries";

function testDb() {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  sqlite
    .prepare("INSERT INTO canvases (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)")
    .run("canvas-1", "Test canvas", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
  return sqlite;
}

test("graph manager creates and updates objects", () => {
  const db = testDb();
  const graph = createGraphManager(db);

  graph.createObject({
    id: "object-1",
    kind: "task",
    title: "Draft",
    content: { body: "first" },
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  const updated = graph.updateObject({
    id: "object-1",
    title: "Revised",
    content: { body: "second" },
    timestamp: "2026-01-01T00:01:00.000Z",
  });

  expect(updated.title).toBe("Revised");
  expect(updated.content).toEqual({ body: "second" });
  expect(updated.updatedAt).toBe("2026-01-01T00:01:00.000Z");
});

test("relation creation rejects dangling object references", () => {
  const db = testDb();
  const graph = createGraphManager(db);
  graph.createObject({
    id: "object-1",
    kind: "task",
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });

  expect(() =>
    graph.createRelation({
      id: "relation-1",
      sourceObjectId: "object-1",
      targetObjectId: "missing",
      kind: "depends_on",
      createdBy: "test",
      timestamp: "2026-01-01T00:00:00.000Z",
    }),
  ).toThrow(GraphMutationError);
});

test("deleting a presentation does not delete its object", () => {
  const db = testDb();
  const graph = createGraphManager(db);
  graph.createObject({
    id: "object-1",
    kind: "task",
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  graph.createPresentation({
    id: "presentation-1",
    canvasId: "canvas-1",
    objectId: "object-1",
    kind: "card",
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });

  graph.deletePresentation("presentation-1");

  expect(graph.getPresentation("presentation-1")).toBeUndefined();
  expect(graph.getObject("object-1")?.status).toBe("active");
});

test("archiving an object archives visible presentations", () => {
  const db = testDb();
  const graph = createGraphManager(db);
  graph.createObject({
    id: "object-1",
    kind: "task",
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  graph.createPresentation({
    id: "presentation-1",
    canvasId: "canvas-1",
    objectId: "object-1",
    kind: "card",
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });

  graph.archiveObject("object-1", "2026-01-01T00:02:00.000Z");

  expect(graph.getObject("object-1")?.status).toBe("archived");
  expect(graph.getPresentation("presentation-1")?.status).toBe("archived");
  expect(listCanvasNodes(db).map((node) => node.id)).toEqual([]);
});

test("the same object can appear in more than one presentation", () => {
  const db = testDb();
  const graph = createGraphManager(db);
  graph.createObject({
    id: "object-1",
    kind: "task",
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  for (const id of ["presentation-1", "presentation-2"]) {
    graph.createPresentation({
      id,
      canvasId: "canvas-1",
      objectId: "object-1",
      kind: "card",
      x: id === "presentation-1" ? 0 : 200,
      y: 0,
      width: 100,
      height: 100,
      createdBy: "test",
      timestamp: "2026-01-01T00:00:00.000Z",
    });
  }

  expect(listCanvasNodes(db).map((node) => node.id)).toEqual(["presentation-1", "presentation-2"]);
  expect(graph.listPresentations("canvas-1").map((presentation) => presentation.objectId)).toEqual([
    "object-1",
    "object-1",
  ]);
});

test("legacy canvas rows migrate into graph primitives", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE canvases (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE canvas_nodes (
      id TEXT PRIMARY KEY,
      canvas_id TEXT NOT NULL,
      node_type TEXT NOT NULL,
      referenced_record_id TEXT NOT NULL,
      x REAL NOT NULL,
      y REAL NOT NULL,
      width REAL NOT NULL,
      height REAL NOT NULL,
      metadata_json TEXT,
      content_json TEXT
    );
    CREATE TABLE canvas_links (
      id TEXT PRIMARY KEY,
      canvas_id TEXT NOT NULL,
      from_node TEXT NOT NULL,
      to_node TEXT NOT NULL,
      port TEXT NOT NULL,
      kind TEXT NOT NULL
    );
    CREATE TABLE canvas_frames (
      id TEXT PRIMARY KEY,
      canvas_id TEXT NOT NULL,
      x REAL NOT NULL,
      y REAL NOT NULL,
      width REAL NOT NULL,
      height REAL NOT NULL,
      title TEXT NOT NULL,
      color TEXT NOT NULL
    );
  `);
  db.prepare("INSERT INTO canvases (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
    "canvas-1",
    "Migrated",
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:00.000Z",
  );
  db.prepare("INSERT INTO canvas_nodes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    "node-1",
    "canvas-1",
    "task",
    "",
    10,
    20,
    100,
    80,
    '{"priority":"high"}',
    '{"body":"source"}',
  );
  db.prepare("INSERT INTO canvas_nodes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    "node-2",
    "canvas-1",
    "data",
    "",
    220,
    20,
    100,
    80,
    null,
    null,
  );
  db.prepare("INSERT INTO canvas_links VALUES (?, ?, ?, ?, ?, ?)").run(
    "link-1",
    "canvas-1",
    "node-1",
    "node-2",
    "blue",
    "follows_up",
  );
  db.prepare("INSERT INTO canvas_frames VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    "frame-1",
    "canvas-1",
    0,
    0,
    400,
    300,
    "Legacy frame",
    "#64748b",
  );

  initializeDaemonDatabase(db);
  const graph = createGraphManager(db);

  expect(graph.getObject("node-1")?.content).toEqual({ body: "source" });
  expect(graph.getRelation("link-1")).toMatchObject({
    sourceObjectId: "node-2",
    targetObjectId: "node-1",
    kind: "derived_from",
  });
  expect(listCanvasNodes(db).map((node) => node.id)).toEqual(["node-1", "node-2"]);
  expect(listCanvasLinks(db, "canvas-1")).toEqual([
    {
      id: "edge:link-1:node-1:node-2",
      canvasId: "canvas-1",
      from: "node-1",
      to: "node-2",
      port: "blue",
      kind: "follows_up",
      style: "solid",
      routing: "arc",
    },
  ]);
  expect(listCanvasFrames(db, "canvas-1").map((frame) => frame.title)).toEqual(["Legacy frame"]);
  expect(
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('canvas_nodes', 'canvas_links', 'canvas_frames')",
      )
      .all(),
  ).toEqual([]);
});

test("saving projected links for multiple presentations preserves one semantic relation", () => {
  const db = testDb();
  const graph = createGraphManager(db);
  for (const id of ["source", "target"]) {
    graph.createObject({
      id,
      kind: "task",
      createdBy: "test",
      timestamp: "2026-01-01T00:00:00.000Z",
    });
  }
  for (const [id, objectId, x] of [
    ["source-a", "source", 0],
    ["source-b", "source", 200],
    ["target-a", "target", 400],
  ] as const) {
    graph.createPresentation({
      id,
      canvasId: "canvas-1",
      objectId,
      kind: "card",
      x,
      y: 0,
      width: 100,
      height: 80,
      createdBy: "test",
      timestamp: "2026-01-01T00:00:00.000Z",
    });
  }
  graph.createRelation({
    id: "relation:with:colons",
    sourceObjectId: "source",
    targetObjectId: "target",
    kind: "depends_on",
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });

  const links = listCanvasLinks(db, "canvas-1");
  saveCanvasGraph(db, "canvas-1", { canvasId: "canvas-1", links }, "2026-01-01T00:01:00.000Z");

  expect(links).toHaveLength(2);
  expect(links.map((link) => link.id)).toContain("edge:relation:with:colons:source-b:target-a");
  expect(graph.listRelations().map((relation) => relation.id)).toEqual(["relation:with:colons"]);
});

test("workspace creation creates a workspace object", () => {
  const db = testDb();
  const graph = createGraphManager(db);

  const workspace = graph.createWorkspace({
    id: "workspace-1",
    title: "Launch plan",
    objective: "Plan the launch.",
    instructions: "Keep decisions explicit.",
    contextPolicy: { includeNeighbors: true },
    permissions: { canWrite: false },
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });

  expect(workspace.objective).toBe("Plan the launch.");
  expect(graph.getObject("workspace-1")?.kind).toBe("workspace");
  expect(graph.getWorkspace("workspace-1")?.contextPolicy).toEqual({ includeNeighbors: true });
});

test("workspace membership is an explicit contains relation", () => {
  const db = testDb();
  const graph = createGraphManager(db);
  graph.createWorkspace({
    id: "workspace-1",
    title: "Launch plan",
    objective: "Plan the launch.",
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  graph.createObject({
    id: "object-1",
    kind: "task",
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });

  const relation = graph.addToWorkspace({
    workspaceId: "workspace-1",
    objectId: "object-1",
    createdBy: "test",
    timestamp: "2026-01-01T00:01:00.000Z",
    rationale: "User added it to the workspace.",
  });

  expect(relation.kind).toBe("contains");
  expect(relation.status).toBe("confirmed");
  expect(relation.origin).toBe("user");
  expect(graph.containingWorkspaceForObject("object-1")?.id).toBe("workspace-1");
});

test("visual-only frames are distinct from workspace frames", () => {
  const db = testDb();
  const graph = createGraphManager(db);
  graph.createPresentation({
    id: "frame-1",
    canvasId: "canvas-1",
    kind: "frame",
    x: 0,
    y: 0,
    width: 400,
    height: 300,
    title: "Visual group",
    color: "#64748b",
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });

  expect(graph.getPresentation("frame-1")?.objectId).toBeUndefined();
  expect(graph.listWorkspaces()).toEqual([]);
  expect(listCanvasFrames(db, "canvas-1").map((frame) => frame.id)).toEqual(["frame-1"]);
});

test("moving a card into a frame does not create semantic workspace membership", () => {
  const db = testDb();
  const graph = createGraphManager(db);
  graph.createWorkspace({
    id: "workspace-1",
    title: "Launch plan",
    objective: "Plan the launch.",
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  graph.createPresentation({
    id: "workspace-frame-1",
    canvasId: "canvas-1",
    objectId: "workspace-1",
    kind: "frame",
    x: 0,
    y: 0,
    width: 400,
    height: 300,
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  graph.createObject({
    id: "object-1",
    kind: "task",
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  graph.createPresentation({
    id: "presentation-1",
    canvasId: "canvas-1",
    objectId: "object-1",
    kind: "card",
    x: 500,
    y: 500,
    width: 120,
    height: 80,
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });

  graph.updatePresentation({
    id: "presentation-1",
    x: 50,
    y: 50,
    timestamp: "2026-01-01T00:02:00.000Z",
  });

  expect(graph.containingWorkspaceForObject("object-1")).toBeUndefined();
  expect(graph.listRelations()).toEqual([]);
});

test("saving a workspace frame preserves its workspace object reference", () => {
  const db = testDb();
  const graph = createGraphManager(db);
  graph.createWorkspace({
    id: "workspace-1",
    title: "Launch plan",
    objective: "Plan the launch.",
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  graph.createPresentation({
    id: "workspace-frame-1",
    canvasId: "canvas-1",
    objectId: "workspace-1",
    kind: "frame",
    x: 0,
    y: 0,
    width: 400,
    height: 300,
    title: "Launch plan",
    color: "#9bbef0",
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });

  saveCanvasGraph(
    db,
    "canvas-1",
    {
      canvasId: "canvas-1",
      frames: [
        {
          id: "workspace-frame-1",
          canvasId: "canvas-1",
          x: 20,
          y: 30,
          width: 420,
          height: 320,
          title: "Launch plan",
          color: "#9bbef0",
        },
      ],
    },
    "2026-01-01T00:05:00.000Z",
  );

  expect(graph.getPresentation("workspace-frame-1")?.objectId).toBe("workspace-1");
  expect(graph.getObject("workspace-1")?.kind).toBe("workspace");
  expect(listCanvasFrames(db, "canvas-1")[0].objectId).toBe("workspace-1");
  expect(listCanvasNodes(db)).toEqual([]);
});

test("saving legacy colon-delimited link ids keeps links from the same source distinct", () => {
  const db = testDb();
  saveCanvasGraph(
    db,
    "canvas-1",
    {
      canvasId: "canvas-1",
      nodes: [
        {
          id: "context",
          canvasId: "canvas-1",
          nodeType: "data",
          x: 0,
          y: 0,
          width: 240,
          height: 120,
          content: { title: "Context" },
          metadata: {},
        },
        {
          id: "task",
          canvasId: "canvas-1",
          nodeType: "task",
          x: 280,
          y: 0,
          width: 240,
          height: 120,
          content: { title: "Task" },
          metadata: {},
        },
        {
          id: "report",
          canvasId: "canvas-1",
          nodeType: "report",
          x: 280,
          y: 160,
          width: 240,
          height: 120,
          content: { title: "Report" },
          metadata: {},
        },
      ],
      links: [
        {
          id: "context:green:task",
          canvasId: "canvas-1",
          from: "context",
          to: "task",
          port: "green",
          kind: "references",
        },
        {
          id: "context:green:report",
          canvasId: "canvas-1",
          from: "context",
          to: "report",
          port: "green",
          kind: "references",
        },
        {
          id: "task:green:report",
          canvasId: "canvas-1",
          from: "task",
          to: "report",
          port: "green",
          kind: "spawned",
        },
      ],
    },
    "2026-01-01T00:05:00.000Z",
  );

  expect(
    listCanvasLinks(db, "canvas-1").map((link) => `${link.from}->${link.to}:${link.kind}`),
  ).toEqual(["context->report:references", "context->task:references", "task->report:spawned"]);
});

test("saving graph links preserves existing relation provenance metadata", () => {
  const db = testDb();
  const graph = createGraphManager(db);
  for (const id of ["prompt", "output"]) {
    graph.createObject({
      id,
      kind: "image",
      title: id,
      createdBy: "test",
      timestamp: "2026-01-01T00:00:00.000Z",
    });
    graph.createPresentation({
      id,
      canvasId: "canvas-1",
      objectId: id,
      kind: "card",
      x: id === "prompt" ? 0 : 320,
      y: 0,
      width: 240,
      height: 120,
      createdBy: "test",
      timestamp: "2026-01-01T00:00:00.000Z",
    });
  }
  graph.createRelation({
    id: "agent-produced-link",
    sourceObjectId: "prompt",
    targetObjectId: "output",
    kind: "produced",
    status: "confirmed",
    origin: "agent",
    metadata: { provider: "openrouter", model: "bytedance-seed/seedream-4.5" },
    createdBy: "agent",
    timestamp: "2026-01-01T00:01:00.000Z",
  });

  saveCanvasGraph(
    db,
    "canvas-1",
    {
      canvasId: "canvas-1",
      links: [
        {
          id: "agent-produced-link",
          canvasId: "canvas-1",
          from: "prompt",
          to: "output",
          port: "green",
          kind: "produced",
          style: "dashed",
          routing: "elbow",
        },
      ],
    },
    "2026-01-01T00:05:00.000Z",
  );

  expect(graph.getRelation("agent-produced-link")).toMatchObject({
    origin: "agent",
    metadata: {
      provider: "openrouter",
      model: "bytedance-seed/seedream-4.5",
      legacyPort: "green",
      legacyKind: "produced",
      visualStyle: "dashed",
      visualRouting: "elbow",
    },
  });
  expect(listCanvasLinks(db, "canvas-1")).toContainEqual(
    expect.objectContaining({
      id: "agent-produced-link",
      style: "dashed",
      routing: "elbow",
    }),
  );
});

test("saving visual agent uses links preserves semantic agent input direction", () => {
  const db = testDb();
  const graph = createGraphManager(db);
  for (const [id, kind] of [
    ["image-1", "image"],
    ["agent-1", "agent_task"],
  ] as const) {
    graph.createObject({
      id,
      kind,
      title: id,
      createdBy: "test",
      timestamp: "2026-01-01T00:00:00.000Z",
    });
    graph.createPresentation({
      id,
      canvasId: "canvas-1",
      objectId: id,
      kind: "card",
      x: id === "image-1" ? 0 : 320,
      y: 0,
      width: 240,
      height: 120,
      createdBy: "test",
      timestamp: "2026-01-01T00:00:00.000Z",
    });
  }

  saveCanvasGraph(
    db,
    "canvas-1",
    {
      canvasId: "canvas-1",
      links: [
        {
          id: "agent-1-uses-image-1",
          canvasId: "canvas-1",
          from: "image-1",
          to: "agent-1",
          port: "green",
          kind: "uses",
        },
      ],
    },
    "2026-01-01T00:05:00.000Z",
  );

  expect(graph.getRelation("agent-1-uses-image-1")).toMatchObject({
    sourceObjectId: "agent-1",
    targetObjectId: "image-1",
    kind: "uses",
  });
  expect(listCanvasLinks(db, "canvas-1")).toContainEqual(
    expect.objectContaining({
      id: "agent-1-uses-image-1",
      from: "image-1",
      to: "agent-1",
      kind: "uses",
    }),
  );
});

test("provenance links render from source context into derived output while saving semantic direction", () => {
  const db = testDb();
  const graph = createGraphManager(db);
  for (const [id, x] of [
    ["prompt-v1", 0],
    ["image-v1", 320],
    ["prompt-v2", 0],
  ] as const) {
    graph.createObject({
      id,
      kind: "image",
      title: id,
      createdBy: "test",
      timestamp: "2026-01-01T00:00:00.000Z",
    });
    graph.createPresentation({
      id,
      canvasId: "canvas-1",
      objectId: id,
      kind: "card",
      x,
      y: id === "prompt-v2" ? 220 : 0,
      width: 240,
      height: 120,
      createdBy: "test",
      timestamp: "2026-01-01T00:00:00.000Z",
    });
  }
  graph.createRelation({
    id: "prompt-v2-derived-prompt-v1",
    sourceObjectId: "prompt-v2",
    targetObjectId: "prompt-v1",
    kind: "derived_from",
    status: "confirmed",
    origin: "agent",
    createdBy: "agent",
    timestamp: "2026-01-01T00:01:00.000Z",
  });
  graph.createRelation({
    id: "prompt-v2-references-image-v1",
    sourceObjectId: "prompt-v2",
    targetObjectId: "image-v1",
    kind: "references",
    status: "confirmed",
    origin: "agent",
    createdBy: "agent",
    timestamp: "2026-01-01T00:01:00.000Z",
  });

  expect(listCanvasLinks(db, "canvas-1")).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: "edge:prompt-v2-derived-prompt-v1:prompt-v1:prompt-v2",
        from: "prompt-v1",
        to: "prompt-v2",
        kind: "follows_up",
      }),
      expect.objectContaining({
        id: "edge:prompt-v2-references-image-v1:image-v1:prompt-v2",
        from: "image-v1",
        to: "prompt-v2",
        kind: "references",
      }),
    ]),
  );

  saveCanvasGraph(
    db,
    "canvas-1",
    {
      canvasId: "canvas-1",
      links: [
        {
          id: "prompt-v2-derived-prompt-v1",
          canvasId: "canvas-1",
          from: "prompt-v1",
          to: "prompt-v2",
          port: "green",
          kind: "follows_up",
        },
        {
          id: "prompt-v2-references-image-v1",
          canvasId: "canvas-1",
          from: "image-v1",
          to: "prompt-v2",
          port: "green",
          kind: "references",
        },
      ],
    },
    "2026-01-01T00:05:00.000Z",
  );

  expect(graph.getRelation("prompt-v2-derived-prompt-v1")).toMatchObject({
    sourceObjectId: "prompt-v2",
    targetObjectId: "prompt-v1",
    kind: "derived_from",
  });
  expect(graph.getRelation("prompt-v2-references-image-v1")).toMatchObject({
    sourceObjectId: "prompt-v2",
    targetObjectId: "image-v1",
    kind: "references",
  });
});

test("failed graph saves roll back every earlier mutation in the request", () => {
  const db = testDb();
  const node = {
    id: "node-atomic",
    canvasId: "canvas-1",
    nodeType: "text" as const,
    x: 100,
    y: 100,
    width: 252,
    height: 132,
    content: { title: "Before" },
  };
  saveCanvasGraph(
    db,
    "canvas-1",
    { canvasId: "canvas-1", nodes: [node] },
    "2026-01-01T00:01:00.000Z",
  );

  expect(() =>
    saveCanvasGraph(
      db,
      "canvas-1",
      {
        canvasId: "canvas-1",
        nodes: [{ ...node, x: 999, content: { title: "Should roll back" } }],
        links: [
          {
            id: "invalid-link",
            canvasId: "canvas-1",
            from: node.id,
            to: "missing-node",
            port: "blue",
            kind: "uses",
          },
        ],
      },
      "2026-01-01T00:02:00.000Z",
    ),
  ).toThrow("Canvas link target has no durable object");

  expect(listCanvasNodes(db).find((candidate) => candidate.id === node.id)).toMatchObject({
    x: 100,
    content: { title: "Before" },
  });
});

test("graph saves reject unknown canvases and cross-canvas presentation ids", () => {
  const db = testDb();
  const node = {
    id: "shared-presentation-id",
    canvasId: "canvas-1",
    nodeType: "text" as const,
    x: 100,
    y: 100,
    width: 252,
    height: 132,
    content: { title: "Original" },
  };
  saveCanvasGraph(
    db,
    "canvas-1",
    { canvasId: "canvas-1", nodes: [node] },
    "2026-01-01T00:01:00.000Z",
  );

  expect(() =>
    saveCanvasGraph(
      db,
      "missing-canvas",
      { canvasId: "missing-canvas", nodes: [{ ...node, canvasId: "missing-canvas" }] },
      "2026-01-01T00:02:00.000Z",
    ),
  ).toThrow("Unknown canvas");

  db.prepare("INSERT INTO canvases (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
    "canvas-2",
    "Second canvas",
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:00.000Z",
  );
  expect(() =>
    saveCanvasGraph(
      db,
      "canvas-2",
      { canvasId: "canvas-2", nodes: [{ ...node, canvasId: "canvas-2" }] },
      "2026-01-01T00:03:00.000Z",
    ),
  ).toThrow("already used by another canvas");
  expect(listCanvasNodes(db).find((candidate) => candidate.id === node.id)?.canvasId).toBe(
    "canvas-1",
  );
});

test("graph saves reject links whose endpoints are not both on the target canvas", () => {
  const db = testDb();
  db.prepare("INSERT INTO canvases (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
    "canvas-2",
    "Second canvas",
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:00.000Z",
  );
  for (const [id, canvasId] of [
    ["node-a", "canvas-1"],
    ["node-b", "canvas-2"],
  ] as const) {
    saveCanvasGraph(
      db,
      canvasId,
      {
        canvasId,
        nodes: [
          {
            id,
            canvasId,
            nodeType: "text",
            x: 0,
            y: 0,
            width: 252,
            height: 132,
            content: { title: id },
          },
        ],
      },
      "2026-01-01T00:01:00.000Z",
    );
  }

  expect(() =>
    saveCanvasGraph(
      db,
      "canvas-1",
      {
        canvasId: "canvas-1",
        links: [
          {
            id: "cross-canvas",
            canvasId: "canvas-1",
            from: "node-a",
            to: "node-b",
            port: "blue",
            kind: "uses",
          },
        ],
      },
      "2026-01-01T00:02:00.000Z",
    ),
  ).toThrow("cannot connect presentations from another canvas");
  expect(createGraphManager(db).getRelation("cross-canvas")).toBeUndefined();
});

test("graph saves reject stale revisions without overwriting newer state", () => {
  const db = testDb();
  const node = {
    id: "revision-node",
    canvasId: "canvas-1",
    nodeType: "text" as const,
    x: 10,
    y: 20,
    width: 252,
    height: 132,
    content: { title: "Current" },
  };
  const saved = saveCanvasGraph(
    db,
    "canvas-1",
    { canvasId: "canvas-1", expectedRevision: 0, nodes: [node] },
    "2026-01-01T00:01:00.000Z",
  );

  expect(saved.revision).toBe(1);
  expect(() =>
    saveCanvasGraph(
      db,
      "canvas-1",
      {
        canvasId: "canvas-1",
        expectedRevision: 0,
        nodes: [{ ...node, x: 999, content: { title: "Stale overwrite" } }],
      },
      "2026-01-01T00:02:00.000Z",
    ),
  ).toThrow("revision conflict");
  expect(listCanvasNodes(db).find((candidate) => candidate.id === node.id)).toMatchObject({
    x: 10,
    content: { title: "Current" },
  });
  expect(
    (
      db.prepare("SELECT revision FROM canvases WHERE id = ?").get("canvas-1") as {
        revision: number;
      }
    ).revision,
  ).toBe(1);
});

test("updating a shared object invalidates every canvas that presents it", () => {
  const db = testDb();
  db.prepare("INSERT INTO canvases (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
    "canvas-2",
    "Second canvas",
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:00.000Z",
  );
  const graph = createGraphManager(db);
  graph.createObject({
    id: "shared-object",
    kind: "text",
    content: { title: "Original" },
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  for (const [id, canvasId] of [
    ["shared-on-1", "canvas-1"],
    ["shared-on-2", "canvas-2"],
  ] as const) {
    graph.createPresentation({
      id,
      canvasId,
      objectId: "shared-object",
      kind: "card",
      x: 0,
      y: 0,
      width: 252,
      height: 132,
      createdBy: "test",
      timestamp: "2026-01-01T00:00:00.000Z",
    });
  }

  saveCanvasGraph(
    db,
    "canvas-1",
    {
      canvasId: "canvas-1",
      expectedRevision: 0,
      nodes: [
        {
          id: "shared-on-1",
          canvasId: "canvas-1",
          nodeType: "text",
          x: 0,
          y: 0,
          width: 252,
          height: 132,
          content: { title: "Updated" },
        },
      ],
    },
    "2026-01-01T00:01:00.000Z",
  );

  expect(db.prepare("SELECT id, revision FROM canvases ORDER BY id").all()).toEqual([
    { id: "canvas-1", revision: 1 },
    { id: "canvas-2", revision: 1 },
  ]);
  expect(() =>
    saveCanvasGraph(
      db,
      "canvas-2",
      {
        canvasId: "canvas-2",
        expectedRevision: 0,
        nodes: [
          {
            id: "shared-on-2",
            canvasId: "canvas-2",
            nodeType: "text",
            x: 0,
            y: 0,
            width: 252,
            height: 132,
            content: { title: "Stale" },
          },
        ],
      },
      "2026-01-01T00:02:00.000Z",
    ),
  ).toThrow("revision conflict");
  expect(graph.getObject("shared-object")?.content).toEqual({ title: "Updated" });
});

test("presentation dimensions must be positive", () => {
  const db = testDb();
  const graph = createGraphManager(db);
  graph.createObject({
    id: "bad-layout-object",
    kind: "text",
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  expect(() =>
    graph.createPresentation({
      id: "bad-layout",
      canvasId: "canvas-1",
      objectId: "bad-layout-object",
      kind: "card",
      x: 0,
      y: 0,
      width: -100,
      height: 0,
      createdBy: "test",
      timestamp: "2026-01-01T00:00:00.000Z",
    }),
  ).toThrow("dimensions must be positive");
});
