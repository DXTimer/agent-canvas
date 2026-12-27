import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { listActiveSessionContextIds } from "./store";

test("preview context reads retain live local owners without decoding checkpoint payloads", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  try {
    const insert = db.prepare(
      `INSERT INTO sessions
       (id, host_id, context_id, runtime_adapter, status, title, prompt,
        created_at, updated_at, placement_owner_host_id, runtime_state_json)
       VALUES (?, ?, ?, 'claude-code', ?, '', '', '', '', ?, ?)`,
    );
    const checkpoint = "invalid legacy checkpoint " + "x".repeat(100_000);
    insert.run("legacy", "local", "a", "running", null, checkpoint);
    insert.run("duplicate", "local", "a", "needs_attention", "local", checkpoint);
    insert.run("attention", "local", "b", "needs_attention", "local", checkpoint);
    insert.run("starting", "local", "starting", "starting", "local", checkpoint);
    insert.run("stopped", "local", "stopped", "stopped", "local", checkpoint);
    insert.run("finished", "local", "finished", "completed", "local", checkpoint);
    insert.run("moved", "local", "moved", "running", "remote", checkpoint);
    insert.run("remote", "remote", "remote", "running", "remote", checkpoint);
    insert.run("non-owner-copy", "remote", "copy", "running", "local", checkpoint);
    expect(listActiveSessionContextIds(db, "local").sort()).toEqual(["a", "b"]);
    expect(listActiveSessionContextIds(db, "remote")).toEqual(["remote"]);
    expect(listActiveSessionContextIds(db, "unknown")).toEqual([]);
    db.prepare("UPDATE sessions SET status = 'stopped' WHERE context_id = 'a'").run();
    expect(listActiveSessionContextIds(db, "local")).toEqual(["b"]);
  } finally {
    db.close();
  }
});
