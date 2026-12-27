import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { persistContext } from "../contexts/store";
import { MIGRATIONS } from "./migrations";
import { retireLegacyOrchestration } from "./retire-legacy-orchestration";

function fixture() {
  const db = new Database(":memory:");
  for (const migration of MIGRATIONS)
    if (migration.id !== "0103-retire-legacy-orchestration") migration.up(db);
  for (const id of ["root", "child", "worker", "ordinary", "maestro-worker"])
    db.prepare(
      "INSERT INTO sessions(id,host_id,context_id,runtime_adapter,status,title,prompt,created_at,updated_at) VALUES (?, 'host', 'ctx', 'codex-cli', 'stopped', ?, '', 'now', 'now')",
    ).run(id, id === "ordinary" ? "Root supervisor redesign" : id);
  persistContext(db, {
    id: "retired-context",
    hostId: "host",
    path: "/tmp/retired-conductor",
    type: "controlled_workspace",
    label: "Legacy",
    createdAt: "now",
    lastUsedAt: "now",
  });
  db.exec("UPDATE sessions SET context_id = 'retired-context' WHERE id = 'root'");
  db.exec(`INSERT INTO root_requests(id,host_id,text,created_at) VALUES ('old', 'host', 'Discarded', 'now');
    INSERT INTO root_generations(id,host_id,session_id,request_id,configuration_json,context_ids_json,token_digest,expires_at,created_at)
      VALUES ('generation','host','root','old','{}','[]','token','later','now');
    INSERT INTO supervision_initiatives(id,objective,state,session_id,budget_conductor_turns,conductor_cwd,conductor_runtime_adapter,conductor_mcp_set_json,conductor_turns_per_generation,created_at,updated_at)
      VALUES ('legacy','Discarded','waiting_human','worker',20,'','codex-cli','[]',10,'now','now'),
        ('adopted','Retained by Maestro','running','maestro-worker',20,'','codex-cli','[]',10,'now','now');
    INSERT INTO supervision_conductor_generations(id,initiative_id,generation,conductor_session_id,reason,started_at)
      VALUES ('child-generation','legacy',1,'child','test','now');
    INSERT INTO maestro_objectives(id,session_id,owner_id,state,record_json)
      VALUES ('current','maestro','human','active','{"workSessionIds":["maestro-worker"]}');
    INSERT INTO attention_items(id,host_id,session_id,type,severity,title,created_at,state)
      VALUES ('discard','host','worker','supervision_question','normal','Discarded','now','open'),
        ('retain','host','ordinary','question','normal','Real user question','now','open');
    INSERT INTO runtime_events(session_id,seq,event_json,timestamp)
      VALUES ('worker',1,'{}','now'), ('ordinary',1,'{}','now');`);
  return db;
}

test("retirement removes only canonical legacy sessions and questions and preserves Maestro ownership", () => {
  const db = fixture();
  try {
    retireLegacyOrchestration(db);
    expect(db.prepare("SELECT id FROM sessions ORDER BY id").all()).toEqual([
      { id: "maestro-worker" },
      { id: "ordinary" },
    ]);
    expect(db.prepare("SELECT id FROM attention_items").all()).toEqual([{ id: "retain" }]);
    expect(db.prepare("SELECT session_id FROM runtime_events").all()).toEqual([
      { session_id: "ordinary" },
    ]);
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE name GLOB 'root_*' OR name GLOB 'supervision_*' OR name = 'maestro_legacy_imports'",
        )
        .all(),
    ).toEqual([]);
    expect(db.prepare("SELECT id FROM maestro_objectives").all()).toEqual([{ id: "current" }]);
    expect(
      db.prepare("SELECT id FROM filesystem_contexts WHERE id = 'retired-context'").get(),
    ).toBeNull();
    retireLegacyOrchestration(db);
    expect(db.prepare("SELECT COUNT(*) AS count FROM sessions").get()).toEqual({ count: 2 });
  } finally {
    db.close();
  }
});

test("a failed retirement rolls back journals, attention, tables, and legacy triggers together", () => {
  const db = fixture();
  try {
    db.exec(
      "CREATE TRIGGER reject_retirement BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'test failure'); END",
    );
    expect(() => retireLegacyOrchestration(db)).toThrow("test failure");
    expect(db.prepare("SELECT COUNT(*) AS count FROM sessions").get()).toEqual({ count: 5 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM root_generations").get()).toEqual({
      count: 1,
    });
    expect(db.prepare("SELECT COUNT(*) AS count FROM runtime_events").get()).toEqual({ count: 2 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM attention_items").get()).toEqual({ count: 2 });
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='trigger' AND name = 'root_progress_sessions_delete'",
        )
        .get(),
    ).toBeTruthy();
  } finally {
    db.close();
  }
});

test("retirement refuses to orphan a still-running legacy runtime", () => {
  const db = fixture();
  try {
    db.exec("UPDATE sessions SET status = 'running' WHERE id = 'worker'");
    expect(() => retireLegacyOrchestration(db)).toThrow("Stop the audited legacy sessions");
    expect(db.prepare("SELECT id FROM root_generations").get()).toEqual({ id: "generation" });
  } finally {
    db.close();
  }
});
