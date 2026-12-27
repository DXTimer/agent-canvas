import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { BUSY_TIMEOUT_MS, openDaemonConnection } from "./busy-timeout";
import { initializeDaemonDatabase } from "./schema";

// A boot died with SQLITE_BUSY because the main connection never set
// busy_timeout while the worker did. The contention test that should have
// caught it set the pragma on its own connection, so it proved SQLite's
// behaviour rather than the daemon's configuration. This asserts the
// configuration; db-client.test.ts covers what the configuration then buys,
// and now opens its main connection the same way production does.

const temporary: string[] = [];
function databasePath() {
  const dir = mkdtempSync(join(tmpdir(), "agent-canvas-busy-"));
  temporary.push(dir);
  const path = join(dir, "test.sqlite");
  const db = new Database(path, { create: true });
  initializeDaemonDatabase(db);
  db.close();
  return path;
}

afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("a connection opened for the daemon has a non-zero busy timeout", () => {
  const db = openDaemonConnection(databasePath());
  expect(db.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: BUSY_TIMEOUT_MS });
  db.close();
});
