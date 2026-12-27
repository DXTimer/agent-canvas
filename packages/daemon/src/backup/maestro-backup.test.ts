import { Database } from "bun:sqlite";
import { test, expect } from "bun:test";
import type { MaestroConversation, MaestroObjective, MaestroOperation } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { MAESTRO_DB_OPS, readMaestro } from "../maestro/store";
import { createBackupActions } from "./actions";

test("Maestro portable history preserves intent and receipts but cannot resume authority or replay work", () => {
  const source = new Database(":memory:"),
    target = new Database(":memory:");
  try {
    initializeDaemonDatabase(source);
    initializeDaemonDatabase(target);
    const at = new Date().toISOString();
    const session = {
      id: "maestro",
      hostId: "source",
      contextId: "ctx",
      runtimeAdapter: "codex-cli" as const,
      status: "running" as const,
      title: "Maestro",
      prompt: "",
      adapterSessionId: "saved-native-identity",
      createdAt: at,
      updatedAt: at,
    };
    MAESTRO_DB_OPS.maestro_create(source, {
      conversation: {
        sessionId: session.id,
        hostId: "source",
        ownerId: "local",
        state: "active",
        epoch: 0,
        automaticTurns: 0,
        configuration: { providerInstanceId: "codex-app-server", model: "test" },
        createdAt: at,
      },
      session,
      context: {
        id: "ctx",
        hostId: "source",
        path: "/tmp/maestro-backup-contract",
        type: "controlled_workspace",
        label: "Maestro",
        createdAt: at,
        lastUsedAt: at,
      },
    });
    const issued = MAESTRO_DB_OPS.maestro_issue(source, { session, timestamp: at });
    MAESTRO_DB_OPS.maestro_admit(source, {
      sessionId: session.id,
      submissionId: "human",
      text: "Continue the saved work",
      timestamp: at,
      automatic: false,
      controlSessionIds: ["selected"],
    });
    const actor = { hostId: "source", token: issued.token, timestamp: at };
    MAESTRO_DB_OPS.maestro_prepare_operation(source, {
      ...actor,
      operation: {
        id: "prepared",
        sessionId: session.id,
        objectiveId: "maestro_human",
        epoch: 1,
        kind: "launch",
        payload: { prompt: "saved launch" },
        state: "prepared",
        createdAt: at,
      },
    });
    const actions = (db: Database, host: string) =>
      createBackupActions({
        db,
        localHostId: host,
        daemonVersion: "contract",
        now: () => at,
        assertLocalWritable: () => {},
      });
    const bundle = actions(source, "source").exportBackup();
    const savedObjective = JSON.parse(String(bundle.tables.maestro_objectives[0].record_json));
    savedObjective.state = "paused";
    savedObjective.pauseReason = "worker_input";
    savedObjective.waitingFor = { sessionId: "selected", requestIds: ["epoch:approval:old"] };
    savedObjective.refinements = [
      { submissionId: "refinement", text: "Inspect the selected work", timestamp: at },
    ];
    bundle.tables.maestro_objectives[0].state = "paused";
    bundle.tables.maestro_objectives[0].record_json = JSON.stringify(savedObjective);
    expect(bundle.tables.maestro_conversations).toHaveLength(1);
    expect(bundle.tables.maestro_operations).toHaveLength(1);
    expect(JSON.stringify(bundle)).not.toContain(issued.token);
    actions(target, "target").importBackup({ bundle });
    expect(
      readMaestro<MaestroConversation>(target, "maestro_conversations", "maestro"),
    ).toMatchObject({ state: "archived", hostId: "target", epoch: 0 });
    expect(
      readMaestro<MaestroConversation>(target, "maestro_conversations", "maestro")?.capabilityId,
    ).toBeUndefined();
    expect(
      readMaestro<MaestroObjective>(target, "maestro_objectives", "maestro_human"),
    ).toMatchObject({ state: "paused", controlSessionIds: [] });
    const restoredObjective = readMaestro<MaestroObjective>(
      target,
      "maestro_objectives",
      "maestro_human",
    )!;
    expect(restoredObjective.waitingFor).toBeUndefined();
    expect(restoredObjective.pauseReason).toBeUndefined();
    expect(restoredObjective.refinements).toEqual(savedObjective.refinements);
    expect(readMaestro<MaestroOperation>(target, "maestro_operations", "prepared")?.state).toBe(
      "delivery_unknown",
    );
    expect(
      target
        .query("SELECT adapter_session_id, status, role FROM sessions WHERE id = 'maestro'")
        .get(),
    ).toMatchObject({
      adapter_session_id: "saved-native-identity",
      status: "stopped",
      role: "maestro",
    });
    expect(
      target.query("SELECT COUNT(*) AS count FROM agent_session_orchestration_capabilities").get(),
    ).toEqual({ count: 0 });
    const invalid = structuredClone(bundle);
    invalid.tables.maestro_objectives[0].record_json = "{}";
    expect(() => actions(target, "target").importBackup({ bundle: invalid })).toThrow(
      "Invalid Maestro backup",
    );
    const wrongOwner = structuredClone(bundle);
    const objective = JSON.parse(String(wrongOwner.tables.maestro_objectives[0].record_json));
    objective.ownerId = "another-owner";
    wrongOwner.tables.maestro_objectives[0].owner_id = objective.ownerId;
    wrongOwner.tables.maestro_objectives[0].record_json = JSON.stringify(objective);
    expect(() => actions(target, "target").importBackup({ bundle: wrongOwner })).toThrow(
      "Invalid Maestro backup",
    );
    const malformedWait = structuredClone(bundle);
    malformedWait.tables.maestro_objectives[0].record_json = JSON.stringify({
      ...savedObjective,
      waitingFor: { sessionId: "selected", requestIds: [42] },
    });
    expect(() => actions(target, "target").importBackup({ bundle: malformedWait })).toThrow(
      "Invalid Maestro backup",
    );
  } finally {
    source.close();
    target.close();
  }
});
