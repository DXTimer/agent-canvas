import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "./schema";
import { migrateProviderTransports } from "./provider-transport-migration";
import { insertSession, getProviderInstance, getProviderSessionBinding } from "../sessions/store";

test("transport cutover migrates profiles and native bindings in place and is idempotent", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  try {
    db.prepare(
      `INSERT INTO filesystem_contexts (id,host_id,path,type,label,created_at,last_used_at)
      VALUES ('ctx','host','/tmp/transport-cutover','repo_main','test','now','now')`,
    ).run();
    for (const [id, kind, transport] of [
      ["claude-old", "claude-code", "acp"],
      ["codex-old", "codex-cli", "codex-json"],
      ["cursor-old", "cursor", "acp"],
    ]) {
      db.prepare(`INSERT INTO provider_instances VALUES (?,?,?,?,?,?,?,?,?)`).run(
        id,
        kind,
        "host",
        "Custom profile",
        transport,
        JSON.stringify({
          model: "chosen-model",
          env: { TEST_POLICY: "keep" },
          ...(transport === "acp" ? { command: "old-acp", args: ["old"] } : {}),
        }),
        1,
        "now",
        "now",
      );
      insertSession(db, {
        id,
        hostId: "host",
        contextId: "ctx",
        runtimeAdapter: kind as never,
        status: "stopped",
        adapterSessionId: `native-${id}`,
        prompt: "saved prompt",
        title: id,
        launchOptions: {
          runtimeMode: "approval-required",
          model: "session-model",
          networkAccess: false,
        },
        createdAt: "now",
        updatedAt: "now",
      });
      db.prepare("INSERT INTO provider_session_bindings VALUES (?,?,?,?,?,?)").run(
        id,
        id,
        `native-${id}`,
        `cursor-${id}`,
        JSON.stringify({ transport, privateMetadata: "keep" }),
        "stopped",
      );
    }
    migrateProviderTransports(db);
    const first = JSON.stringify(db.prepare("SELECT * FROM provider_instances ORDER BY id").all());
    migrateProviderTransports(db);
    expect(JSON.stringify(db.prepare("SELECT * FROM provider_instances ORDER BY id").all())).toBe(
      first,
    );
    expect(getProviderInstance(db, "claude-old")).toMatchObject({
      transport: "claude-sdk",
      config: { model: "chosen-model", env: { TEST_POLICY: "keep" } },
    });
    expect(getProviderInstance(db, "claude-old")?.config.command).toBeUndefined();
    expect(getProviderInstance(db, "codex-old")?.transport).toBe("codex-app-server");
    expect(getProviderInstance(db, "cursor-old")).toBeUndefined();
    expect(getProviderSessionBinding(db, "claude-old")).toMatchObject({
      providerInstanceId: "claude-old",
      adapterSessionId: "native-claude-old",
      resumeCursor: "cursor-claude-old",
      runtimePayload: {
        transport: "claude-sdk",
        cwd: "/tmp/transport-cutover",
        privateMetadata: "keep",
      },
    });
    expect(
      db
        .prepare("SELECT adapter_session_id, launch_options_json FROM sessions WHERE id = ?")
        .get("codex-old"),
    ).toMatchObject({
      adapter_session_id: "native-codex-old",
      launch_options_json: JSON.stringify({
        runtimeMode: "approval-required",
        model: "session-model",
        networkAccess: false,
      }),
    });
    expect(db.prepare("SELECT count(*) AS n FROM sessions").get()).toEqual({ n: 3 });
  } finally {
    db.close();
  }
});
