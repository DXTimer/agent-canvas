import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Database } from "bun:sqlite";

const sourcePort = process.env.AGENT_CANVAS_VERIFY_CONTENT_BACKUP_SOURCE_PORT ?? "5167";
const restorePort = process.env.AGENT_CANVAS_VERIFY_CONTENT_BACKUP_RESTORE_PORT ?? "5168";
const root = resolve(".tmp/verify-content-backup");
const sourceData = resolve(root, "source-data");
const restoreData = resolve(root, "restore-data");
const originalPath = resolve(root, "original.txt");
const archivePath = resolve(root, "content.acbackup");
const passphrase = "content-backup-verification-passphrase";
const original = Buffer.from(
  "Agent Canvas content-bearing backup verification.\n".repeat(257),
  "utf8",
);
const expectedSha256 = createHash("sha256").update(original).digest("hex");
const compiledDaemon = resolve(
  process.env.AGENT_CANVAS_VERIFY_CONTENT_BACKUP_DAEMON ?? "dist/agent-canvas-daemon",
);
if (process.env.AGENT_CANVAS_VERIFY_CONTENT_BACKUP_DAEMON && !existsSync(compiledDaemon))
  throw new Error("The explicitly selected compiled daemon does not exist.");
const useCompiled = existsSync(compiledDaemon);

rmSync(root, { recursive: true, force: true });
mkdirSync(root, { recursive: true });
writeFileSync(originalPath, original, { mode: 0o600 });

const source = startDaemon("content-backup-source", sourcePort, sourceData);
let restored;
try {
  await waitForDaemon(source, sourcePort);
  const outcome = await importFile(sourcePort, readFileSync(originalPath));
  const archived = await json(sourcePort, "/api/backups/content/export", {
    method: "POST",
    body: JSON.stringify({ archivePath, passphrase }),
  });
  assert(
    archived.manifest.blobs.some((blob) => blob.sha256 === expectedSha256),
    "archive closure",
  );

  await stopDaemon(source);
  rmSync(originalPath, { force: true });
  rmSync(sourceData, { recursive: true, force: true });

  restored = startDaemon("content-backup-restore", restorePort, restoreData);
  await waitForDaemon(restored, restorePort);
  const result = await json(restorePort, "/api/backups/content/restore", {
    method: "POST",
    body: JSON.stringify({
      archivePath,
      passphrase,
      mode: "clean",
      confirmClean: "DELETE_EXISTING_PORTABLE_STATE",
    }),
  });
  assert(result.mode === "clean", "clean restore mode");
  const restoredSource = await json(
    restorePort,
    `/api/data-sources/${encodeURIComponent(outcome.sourceItemId)}`,
  );
  assert(restoredSource.state === "ready_on_main", "restored managed source readiness");

  const content = await json(
    restorePort,
    `/api/source-revisions/${encodeURIComponent(outcome.sourceRevisionId)}/content`,
  );
  const primary = content.resources.find((resource) => resource.role === "primary");
  assert(primary?.availability === "managed", "managed primary visibility");
  const response = await fetch(
    `http://127.0.0.1:${restorePort}/api/source-revision-resources/${encodeURIComponent(primary.id)}/content`,
    { headers: { origin: "http://127.0.0.1:5173" } },
  );
  assert(response.ok, `restored resource response ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const actualSha256 = createHash("sha256").update(bytes).digest("hex");
  assert(bytes.byteLength === original.byteLength, "restored byte length");
  assert(actualSha256 === expectedSha256, "restored SHA-256");
  const restoredDb = new Database(resolve(restoreData, "agent-canvas.sqlite"), {
    readonly: true,
  });
  const replica = restoredDb
    .prepare("SELECT state FROM content_replicas WHERE blob_sha256 = ? AND location_id = ?")
    .get(expectedSha256, "content-backup-restore");
  restoredDb.close();
  assert(replica?.state === "ready", "restored verified replica inventory");

  console.log(
    JSON.stringify(
      {
        ok: true,
        compiledDaemon: useCompiled,
        archiveId: result.archiveId,
        sourceItemId: outcome.sourceItemId,
        sourceRevisionId: outcome.sourceRevisionId,
        requiredBlobCount: archived.manifest.blobs.length,
        restoredBlobCount: result.restoredBlobCount,
        reusedBlobCount: result.reusedBlobCount,
        originalDeletedBeforeRestore: !existsSync(originalPath),
        oldDataDeletedBeforeRestore: !existsSync(sourceData),
        bytes: bytes.byteLength,
        sha256: actualSha256,
        sourceState: restoredSource.state,
        replicaState: replica.state,
      },
      null,
      2,
    ),
  );
} finally {
  await stopDaemon(source);
  if (restored) await stopDaemon(restored);
}

async function importFile(port, bytes) {
  const created = await json(port, "/api/file-imports", {
    method: "POST",
    body: JSON.stringify({
      idempotencyKey: crypto.randomUUID(),
      acquisitionChannel: "picker",
      mode: "managed_copy",
      distinctSource: true,
      files: [
        {
          fileName: "original.txt",
          sizeBytes: bytes.byteLength,
          declaredMediaType: "text/plain",
        },
      ],
    }),
  });
  const part = created.fileImport.parts[0];
  const capability = created.uploads[0];
  const uploaded = await fetch(
    `http://127.0.0.1:${port}/api/file-imports/${encodeURIComponent(created.fileImport.id)}/files/${encodeURIComponent(part.id)}/content`,
    {
      method: "PUT",
      headers: {
        "content-range": `bytes 0-${bytes.byteLength - 1}/${bytes.byteLength}`,
        "x-agent-canvas-upload-capability": capability.capability,
      },
      body: bytes,
    },
  );
  assert(uploaded.ok, `upload response ${uploaded.status}`);
  const finalized = await json(
    port,
    `/api/file-imports/${encodeURIComponent(created.fileImport.id)}/finalize`,
    { method: "POST" },
  );
  assert(finalized.fileImport.state === "completed", "completed import");
  const outcome = finalized.outcomes[0];
  assert(outcome.blobSha256 === expectedSha256, "import SHA-256");
  return outcome;
}

function startDaemon(hostId, port, dataDir) {
  const command = useCompiled ? compiledDaemon : "bun";
  const args = useCompiled ? [] : ["packages/daemon/src/index.ts"];
  const child = spawn(command, args, {
    cwd: resolve("."),
    env: {
      ...process.env,
      AGENT_CANVAS_HOST_ID: hostId,
      AGENT_CANVAS_DAEMON_PORT: port,
      AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
      AGENT_CANVAS_DATA_DIR: dataDir,
      AGENT_CANVAS_ALLOWED_ROOTS: `${root}:${resolve(".")}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk.toString()));
  child.stderr.on("data", (chunk) => (output += chunk.toString()));
  return { child, output: () => output };
}

async function waitForDaemon(daemon, port) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (daemon.child.exitCode !== null || daemon.child.signalCode !== null)
      throw new Error(`Daemon exited before becoming healthy.\n${daemon.output()}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(Math.min(2000, Math.max(1, deadline - Date.now()))),
      });
      if (response.ok) return;
    } catch {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 200));
    }
  }
  throw new Error(`Daemon did not become healthy.\n${daemon.output()}`);
}

async function stopDaemon(daemon) {
  if (daemon.child.exitCode !== null || daemon.child.signalCode !== null) return;
  daemon.child.kill("SIGTERM");
  await Promise.race([
    once(daemon.child, "exit"),
    new Promise((resolveDelay) => setTimeout(resolveDelay, 1_500)),
  ]);
}

async function json(port, path, init = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    ...init,
    headers: {
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...init.headers,
    },
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} returned ${response.status}: ${text}`);
  return JSON.parse(text);
}

function assert(condition, label) {
  if (!condition) throw new Error(`Content backup verification failed: ${label}.`);
}
