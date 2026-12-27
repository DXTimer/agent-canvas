import assert from "node:assert/strict";
import { readFile, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { getSession, getProviderInstance } from "../packages/daemon/src/sessions/store";
import { contextFromRow } from "../packages/daemon/src/contexts/records";
import {
  materializeSessionLibraryOverlay,
  removeSessionLibraryOverlay,
  sessionLibraryOverlayRuntime,
} from "../packages/daemon/src/sessions/session-library-overlay";
import { createCodexAppServerProvider } from "../packages/daemon/src/sessions/provider-runtime/codex-app-server/codex-app-server-provider";

// Reuse only an explicitly preserved disposable HTTP fault run, without generation.
const root = process.env.AGENT_CANVAS_LEGACY_SQLITE_PROOF_ROOT;
assert.ok(
  root &&
    basename(root).startsWith("canvas-http-delivery-") &&
    (await realpath(root)).startsWith(await realpath(tmpdir())),
  "An owned disposable HTTP delivery proof root is required.",
);
const proof = (await readFile(join(root, "native-proof.ndjson"), "utf8"))
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));
const accepted = proof.find((entry) => entry.type === "accepted");
assert.ok(accepted);
const dataDir = join(root, "data"),
  db = new Database(join(dataDir, "agent-canvas.sqlite"));
let provider, binding;
try {
  const row = db
    .query("SELECT id FROM sessions WHERE adapter_session_id = ?")
    .get(accepted.threadId);
  assert.ok(row);
  const session = getSession(db, row.id),
    instance = getProviderInstance(db, "recovery-codex");
  assert.ok(session && instance);
  const context = contextFromRow(
    db.query("SELECT * FROM filesystem_contexts WHERE id = ?").get(session.contextId),
  );
  const options = {
    db,
    dataDir,
    session,
    transport: "codex-app-server",
    sourceCodexHome: join(root, "codex-home"),
    sourceCodexSharedHome: join(root, "codex-home"),
    sourceCodexSqliteHome: join(root, "codex-home"),
  };
  await materializeSessionLibraryOverlay(options);
  const before = sessionLibraryOverlayRuntime(dataDir, session);
  assert.ok(before.processEnv.CODEX_SQLITE_HOME.endsWith("/codex-home"));
  assert.notEqual(before.processEnv.CODEX_SQLITE_HOME, options.sourceCodexHome);
  removeSessionLibraryOverlay(dataDir, session.id);
  assert.equal(await Bun.file(join(before.processEnv.CODEX_HOME, "auth.json")).exists(), false);
  assert.equal(await Bun.file(join(before.processEnv.CODEX_HOME, "config.toml")).exists(), false);
  assert.equal(
    await Bun.file(join(before.processEnv.CODEX_SQLITE_HOME, "thread_history_1.sqlite")).exists(),
    true,
  );
  await materializeSessionLibraryOverlay(options);
  assert.equal(
    sessionLibraryOverlayRuntime(dataDir, session).processEnv.CODEX_SQLITE_HOME,
    before.processEnv.CODEX_SQLITE_HOME,
  );
  provider = createCodexAppServerProvider({
    instance,
    lookupSession: () => session,
    libraryOverlayFor: () => sessionLibraryOverlayRuntime(dataDir, session),
  });
  binding = provider.resumeSession({ session, context });
  await provider.discoverCatalog(binding);
  const nativeIds = await provider.readNativeTurnIds(binding);
  assert.deepEqual(nativeIds, [accepted.turnId]);
  const history = await provider.fetchThreadHistory(binding);
  assert.ok(
    history.some(
      (event) =>
        event.type === "message_chunk" && event.role === "user" && event.turnId === accepted.turnId,
    ),
  );
  const terminal = await provider.reconcileNativeTurn(binding, accepted.turnId);
  assert.equal(terminal.state, "completed");
  assert.equal(terminal.turnId, accepted.turnId);
  const latest = (await readFile(join(root, "native-proof.ndjson"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(
    latest.filter((entry) => entry.type === "turn-start").length,
    1,
    "legacy resume must not generate a replacement prompt",
  );
  console.log(
    JSON.stringify(
      {
        acceptance: "actual Codex legacy overlay SQLite pin survives cleanup and native resume",
        nativeThreadId: accepted.threadId,
        nativeTurnIds: nativeIds,
        generatedNewTurns: 0,
        checks: 10,
      },
      null,
      2,
    ),
  );
} finally {
  if (provider && binding) provider.stopSession(binding);
  await Bun.sleep(200);
  db.close();
}
