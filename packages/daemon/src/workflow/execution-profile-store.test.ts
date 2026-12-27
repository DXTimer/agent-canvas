import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { appliedMigrationIds } from "../db/migrations";
import {
  createWorkflowExecutionProfileStore,
  workflowExecutionProfileDigest,
} from "./execution-profile-store";

const ACTOR = { kind: "human" as const, id: "founder" };
const CONFIG_DIGEST = "a".repeat(64);

describe("workflow execution profiles", () => {
  test("0047 creates immutable, exactly versioned profile storage", () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    expect(appliedMigrationIds(db).has("0047-workflow-execution-profiles")).toBe(true);
    const store = createWorkflowExecutionProfileStore({
      db,
      now: () => "2026-09-09T00:00:00.000Z",
    });
    const input = {
      id: "codex-readonly",
      version: 1,
      title: "Codex read-only",
      providerInstanceId: "codex-app-server",
      providerTransport: "codex-app-server",
      providerConfigDigest: CONFIG_DIGEST,
      runtimeAdapter: "codex-cli" as const,
      runtimeMode: "approval-required" as const,
      model: "gpt-6-astra",
      actor: ACTOR,
    };
    const created = store.create(input);
    expect(created.digest).toBe(
      workflowExecutionProfileDigest({
        id: input.id,
        version: input.version,
        title: input.title,
        providerInstanceId: input.providerInstanceId,
        providerTransport: input.providerTransport,
        providerConfigDigest: input.providerConfigDigest,
        runtimeAdapter: input.runtimeAdapter,
        runtimeMode: input.runtimeMode,
        model: input.model,
      }),
    );
    expect(store.get(input.id, input.version)).toEqual(created);
    expect(store.create(input)).toEqual(created);
    expect(() => store.create({ ...input, model: "gpt-5.6-sol" })).toThrow("immutable");
    expect(() =>
      db.prepare("UPDATE workflow_execution_profiles SET title = 'changed'").run(),
    ).toThrow("immutable");
    expect(() => db.prepare("DELETE FROM workflow_execution_profiles").run()).toThrow(
      "outside a portable restore",
    );
    db.close();
  });

  test("new profile versions reject retired provider transports", () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    const store = createWorkflowExecutionProfileStore({ db });
    for (const providerTransport of ["codex-json", "acp"]) {
      expect(() =>
        store.create({
          id: "retired",
          version: 1,
          title: "Retired",
          providerInstanceId: "codex-old",
          providerTransport,
          providerConfigDigest: CONFIG_DIGEST,
          runtimeAdapter: "codex-cli",
          runtimeMode: "approval-required",
          model: "gpt-6-astra",
          actor: ACTOR,
        }),
      ).toThrow("Unsupported provider transport");
    }
    expect(db.prepare("SELECT count(*) n FROM workflow_execution_profiles").get()).toEqual({
      n: 0,
    });
    db.close();
  });

  test("rejects a restored profile whose immutable digest does not match its fields", () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    db.prepare(
      `INSERT INTO workflow_execution_profiles
       (id, version, title, provider_instance_id, provider_transport, provider_config_digest,
        runtime_adapter, runtime_mode, model, digest, created_by_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "tampered",
      1,
      "Tampered",
      "codex-app-server",
      "codex-app-server",
      CONFIG_DIGEST,
      "codex-cli",
      "approval-required",
      "gpt-6-astra",
      "b".repeat(64),
      JSON.stringify(ACTOR),
      "2026-09-09T00:00:00.000Z",
    );
    const store = createWorkflowExecutionProfileStore({ db });
    expect(() => store.get("tampered", 1)).toThrow("immutable digest check");
    db.close();
  });
});
