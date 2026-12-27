import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { SessionRecord } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import {
  getSession,
  insertSession,
  insertProviderInstance,
  upsertProviderSessionBinding,
} from "../sessions/store";
import { stableId } from "../system/ids";
import { needsClaudeTranscriptStatusReconciliation } from "./claude-status-reconciliation";

test("repair eligibility stays isolated by session, owner, child and completion time", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const at = "2026-10-18T00:00:00.000Z";
  const finished = "2026-10-18T00:00:02.000Z";
  const add = (id: string, overrides: Partial<SessionRecord> = {}) =>
    insertSession(db, {
      id,
      hostId: "local",
      contextId: "ctx",
      runtimeAdapter: "claude-code",
      status: "running",
      adapterSessionId: `original-${id}`,
      title: id,
      prompt: "Unused by repair eligibility",
      createdAt: at,
      updatedAt: finished,
      runtimeSummary: {
        sequence: 1,
        lastActivityAt: finished,
        lastRootTurnFinishedAt: finished,
        activeTools: {},
        activeChildren: {},
      },
      runtimeState: {
        activity: {},
        children: {},
        attention: {
          wait: {
            source: "claude-hooks",
            id: "permission",
            kind: "approval",
            state: "waiting",
            timestamp: at,
          },
        },
      },
      ...overrides,
    });
  try {
    add("old");
    add("newer");
    add("child-only");
    add("no-finish", { runtimeSummary: undefined });
    add("foreign", { hostId: "remote" });
    add("moved", { placement: { ownerHostId: "remote", epoch: 1 } });
    add("resolved");
    const changeWait = (id: string, patch: Record<string, unknown>) => {
      const session = getSession(db, id)!;
      db.prepare("UPDATE sessions SET runtime_state_json = ? WHERE id = ?").run(
        JSON.stringify({
          ...session.runtimeState,
          attention: { wait: { ...session.runtimeState!.attention.wait, ...patch } },
        }),
        id,
      );
    };
    changeWait("newer", { timestamp: "2026-10-18T07:00:02+07:00" }); // same instant, still pending
    changeWait("child-only", { parentThreadId: "root", threadId: "child" });
    changeWait("resolved", { state: "resolved" });
    for (const id of [
      "newer",
      "child-only",
      "no-finish",
      "foreign",
      "moved",
      "resolved",
      "missing",
    ])
      expect(needsClaudeTranscriptStatusReconciliation(db, "local", id)).toBe(false);
    expect(needsClaudeTranscriptStatusReconciliation(db, "local", "old")).toBe(true);
    changeWait("newer", { timestamp: "2026-10-18T07:00:01.999+07:00" });
    expect(needsClaudeTranscriptStatusReconciliation(db, "local", "newer")).toBe(true);
    expect(needsClaudeTranscriptStatusReconciliation(db, "local", "old", "child")).toBe(false);

    const active = getSession(db, "child-only")!;
    db.prepare("UPDATE sessions SET runtime_summary_json = ? WHERE id = ?").run(
      JSON.stringify({
        ...active.runtimeSummary,
        activeChildren: { [stableId(JSON.stringify([active.adapterSessionId, "child"]))]: at },
      }),
      active.id,
    );
    expect(needsClaudeTranscriptStatusReconciliation(db, "local", "child-only", "child")).toBe(
      true,
    );
    insertProviderInstance(db, {
      id: "test-pty",
      kind: "claude-code",
      transport: "claude-pty",
      hostId: "local",
      label: "Claude",
      config: {},
      enabled: true,
      createdAt: at,
      updatedAt: at,
    });
    upsertProviderSessionBinding(db, {
      sessionId: active.id,
      providerInstanceId: "test-pty",
      adapterSessionId: "continued",
      status: "running",
    });
    db.prepare("UPDATE sessions SET runtime_summary_json = ? WHERE id = ?").run(
      JSON.stringify({
        ...active.runtimeSummary,
        activeChildren: { [stableId(JSON.stringify(["continued", "child"]))]: at },
      }),
      active.id,
    );
    expect(needsClaudeTranscriptStatusReconciliation(db, "local", "child-only", "child")).toBe(
      true,
    );
    expect(
      needsClaudeTranscriptStatusReconciliation(db, "local", "child-only", "other-child"),
    ).toBe(false);
    expect(needsClaudeTranscriptStatusReconciliation(db, "local", "old", "child")).toBe(false);
    expect(needsClaudeTranscriptStatusReconciliation(db, "remote", "child-only", "child")).toBe(
      false,
    );
    db.prepare(
      "UPDATE sessions SET runtime_state_json = ?, runtime_summary_json = ? WHERE id = ?",
    ).run("not-json", "not-json", "old");
    expect(needsClaudeTranscriptStatusReconciliation(db, "local", "old")).toBe(false);
    expect(needsClaudeTranscriptStatusReconciliation(db, "local", "old", "child")).toBe(false);
    const escapedWait = JSON.stringify(
      {
        activity: {},
        children: {},
        attention: {
          wait: {
            source: "claude-hooks",
            id: "permission",
            kind: "approval",
            state: "waiting",
            timestamp: at,
          },
        },
      },
      null,
      2,
    ).replace('"waiting"', '"\\u0077aiting"');
    db.prepare(
      "UPDATE sessions SET runtime_state_json = ?, runtime_summary_json = ? WHERE id = ?",
    ).run(escapedWait, JSON.stringify({ lastRootTurnFinishedAt: finished }), "old");
    expect(needsClaudeTranscriptStatusReconciliation(db, "local", "old")).toBe(true);
    db.prepare("UPDATE sessions SET runtime_state_json = ? WHERE id = ?").run(
      JSON.stringify({ attention: { diagnostic: "waiting" } }),
      "old",
    );
    expect(needsClaudeTranscriptStatusReconciliation(db, "local", "old")).toBe(false);
  } finally {
    db.close();
  }
});
