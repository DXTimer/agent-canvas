import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = mkdtempSync(join(tmpdir(), "agent-canvas-tldraw-migration-"));
const sourceDataDir = join(root, "legacy-source");
const restoredDataDir = join(root, "restored-destination");
const sourcePort = process.env.AGENT_CANVAS_VERIFY_TLDRAW_MIGRATION_SOURCE_PORT ?? "5171";
const restoredPort = process.env.AGENT_CANVAS_VERIFY_TLDRAW_MIGRATION_DESTINATION_PORT ?? "5172";
const cwd = resolve(".");

mkdirSync(sourceDataDir, { recursive: true });
mkdirSync(restoredDataDir, { recursive: true });

seedLegacyDatabase(join(sourceDataDir, "agent-canvas.sqlite"));

const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));

function startDaemon({ port, dataDir, hostId }) {
  const child = spawn("bun", ["packages/daemon/src/index.ts"], {
    cwd,
    env: {
      ...process.env,
      AGENT_CANVAS_HOST_ID: hostId,
      AGENT_CANVAS_DAEMON_PORT: port,
      AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
      AGENT_CANVAS_DATA_DIR: dataDir,
      AGENT_CANVAS_ALLOWED_ROOTS: cwd,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk.toString()));
  child.stderr.on("data", (chunk) => (output += chunk.toString()));
  return { child, output: () => output };
}

async function stopDaemon(daemon) {
  if (daemon.child.exitCode !== null || daemon.child.signalCode !== null) return;
  daemon.child.kill("SIGTERM");
  await Promise.race([once(daemon.child, "exit"), delay(1_500)]);
}

async function waitForDaemon(daemon, port) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return;
    } catch {
      await delay(200);
    }
  }
  throw new Error(`Migration verifier daemon did not become healthy.\n${daemon.output()}`);
}

async function request(port, path, init) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    ...init,
    headers: init?.body ? { "content-type": "application/json", ...init.headers } : init?.headers,
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${init?.method ?? "GET"} ${path} returned ${response.status}: ${text}`);
  }
  return text ? JSON.parse(text) : undefined;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

let sourceDaemon;
let restoredDaemon;
try {
  sourceDaemon = startDaemon({
    port: sourcePort,
    dataDir: sourceDataDir,
    hostId: "legacy-source-host",
  });
  await waitForDaemon(sourceDaemon, sourcePort);

  const migrated = await request(sourcePort, "/api/canvases/legacy-canvas/document");
  assertCanonicalLegacyDocument(migrated, "startup migration");
  assertLegacyTablesRemoved(join(sourceDataDir, "agent-canvas.sqlite"));

  const backup = await request(sourcePort, "/api/backups/export", {
    method: "POST",
    body: JSON.stringify({ scope: "local" }),
  });
  assert(
    backup.tables.edge_presentations.some((row) => row.id === "edge:legacy-link:legacy-a:legacy-b"),
    "Portable backup omitted the migrated edge presentation.",
  );
  assert(
    backup.tables.presentations.some((row) => row.id === "legacy-a" && Number(row.rotation) === 0),
    "Portable backup omitted migrated presentation geometry.",
  );

  await stopDaemon(sourceDaemon);
  sourceDaemon = undefined;

  restoredDaemon = startDaemon({
    port: restoredPort,
    dataDir: restoredDataDir,
    hostId: "restored-destination-host",
  });
  await waitForDaemon(restoredDaemon, restoredPort);
  const imported = await request(restoredPort, "/api/backups/import", {
    method: "POST",
    body: JSON.stringify({ bundle: backup, mode: "merge" }),
  });
  assert(imported.ok, "Portable backup import did not complete.");

  const restored = await request(restoredPort, "/api/canvases/legacy-canvas/document");
  assertCanonicalLegacyDocument(restored, "portable restore");
  const restoredProjection = await request(restoredPort, "/api/canvases/legacy-canvas/graph");
  assert(
    restoredProjection.nodes.length === 2,
    "Read-only graph projection did not include both restored nodes.",
  );
  assert(
    restoredProjection.links.length === 1,
    "Read-only graph projection did not include the restored edge.",
  );
  assert(
    restoredProjection.frames.length === 1,
    "Read-only graph projection did not include the restored frame.",
  );

  const moved = await request(restoredPort, "/api/canvases/legacy-canvas/mutations", {
    method: "POST",
    body: JSON.stringify({
      canvasId: "legacy-canvas",
      expectedRevision: restored.revision,
      idempotencyKey: "restored-native-move-v1",
      mutations: [
        {
          type: "updatePresentation",
          id: "legacy-a",
          patch: {
            x: 144,
            y: 188,
            rotation: 0.125,
            stackingIndex: "a2",
            metadata: { tldrawShapeId: "shape:restored-legacy-a" },
          },
        },
      ],
    }),
  });
  const movedPresentation = moved.document.presentations.find(
    (presentation) => presentation.id === "legacy-a",
  );
  assert(
    movedPresentation?.x === 144 &&
      movedPresentation?.y === 188 &&
      movedPresentation?.rotation === 0.125 &&
      movedPresentation?.metadata?.tldrawShapeId === "shape:restored-legacy-a",
    "Restored legacy presentation did not accept a canonical native-shape mutation.",
  );

  await stopDaemon(restoredDaemon);
  restoredDaemon = startDaemon({
    port: restoredPort,
    dataDir: restoredDataDir,
    hostId: "restored-destination-host",
  });
  await waitForDaemon(restoredDaemon, restoredPort);
  const restarted = await request(restoredPort, "/api/canvases/legacy-canvas/document");
  assert(
    restarted.edgePresentations.length === 1,
    "Restart recreated or removed an explicitly restored edge presentation.",
  );
  assert(
    restarted.presentations.find((presentation) => presentation.id === "legacy-a")?.x === 144,
    "Canonical presentation mutation did not survive restart.",
  );

  console.log(
    JSON.stringify(
      {
        ok: true,
        migration: "legacy rows -> canonical document",
        backupFormat: backup.format,
        backupPolicyVersion: backup.policy.version,
        restoredRevision: restarted.revision,
        objectCount: restarted.objects.length,
        presentationCount: restarted.presentations.length,
        edgePresentationCount: restarted.edgePresentations.length,
        readProjection: {
          nodes: restoredProjection.nodes.length,
          links: restoredProjection.links.length,
          frames: restoredProjection.frames.length,
        },
      },
      null,
      2,
    ),
  );
} finally {
  if (sourceDaemon) await stopDaemon(sourceDaemon);
  if (restoredDaemon) await stopDaemon(restoredDaemon);
  rmSync(root, { recursive: true, force: true });
}

function seedLegacyDatabase(databasePath) {
  const db = new Database(databasePath);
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
  db.prepare("INSERT INTO canvases VALUES (?, ?, ?, ?)").run(
    "legacy-canvas",
    "Representative legacy canvas",
    "2025-12-01T00:00:00.000Z",
    "2025-12-01T00:05:00.000Z",
  );
  db.prepare("INSERT INTO canvas_nodes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    "legacy-a",
    "legacy-canvas",
    "task",
    "",
    24,
    36,
    252,
    166,
    '{"priority":"high"}',
    '{"title":"Legacy task","sub":"Migrated from the retired renderer"}',
  );
  db.prepare("INSERT INTO canvas_nodes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    "legacy-b",
    "legacy-canvas",
    "report",
    "",
    420,
    72,
    280,
    190,
    '{"revision":3}',
    '{"title":"Legacy report","sub":"Portable history"}',
  );
  db.prepare("INSERT INTO canvas_links VALUES (?, ?, ?, ?, ?, ?)").run(
    "legacy-link",
    "legacy-canvas",
    "legacy-a",
    "legacy-b",
    "blue",
    "depends_on",
  );
  db.prepare("INSERT INTO canvas_frames VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    "legacy-frame",
    "legacy-canvas",
    0,
    0,
    820,
    420,
    "Legacy frame",
    "#60a5fa",
  );
  db.close();
}

function assertCanonicalLegacyDocument(document, phase) {
  assert(document.objects.length === 2, `${phase}: expected two migrated objects.`);
  assert(document.presentations.length === 3, `${phase}: expected two cards and one frame.`);
  assert(document.relations.length === 1, `${phase}: expected one semantic relation.`);
  assert(document.edgePresentations.length === 1, `${phase}: expected one visual edge.`);
  assert(
    document.edgePresentations[0].sourcePresentationId === "legacy-a" &&
      document.edgePresentations[0].targetPresentationId === "legacy-b",
    `${phase}: visual edge direction changed.`,
  );
}

function assertLegacyTablesRemoved(databasePath) {
  const db = new Database(databasePath, { readonly: true });
  const legacyTables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('canvas_nodes', 'canvas_links', 'canvas_frames')",
    )
    .all();
  db.close();
  assert(legacyTables.length === 0, "Startup migration left legacy canvas tables behind.");
}
