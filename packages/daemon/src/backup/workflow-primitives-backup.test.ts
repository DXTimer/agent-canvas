import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { createWorkflowPrimitivesStore } from "../workflow/primitives-store";
import { createBackupActions } from "./actions";
const now = () => "2026-09-22T00:00:00.000Z";
const actor = { kind: "human", id: "operator" } as const;
test("backup restores primitive history, inboxes and approval snapshots with ownership inactive", () => {
  const source = new Database(":memory:");
  const target = new Database(":memory:");
  try {
    initializeDaemonDatabase(source);
    initializeDaemonDatabase(target);
    const store = createWorkflowPrimitivesStore({ db: source, now });
    store.install(
      "release",
      1,
      {
        state: [{ namespace: "cursor", scope: "workflow", schema: { type: "string" } }],
        events: [{ type: "merged", schema: { type: "object" } }],
        schedules: [
          {
            id: "poll",
            timing: { kind: "interval", everyMs: 60_000, firstAt: "2026-09-20T00:00:00.000Z" },
            action: {
              kind: "event",
              event: {
                workflowId: "release",
                key: "repo",
                eventId: "tick",
                type: "merged",
                payload: {},
              },
            },
          },
        ],
        admission: { kind: "start_or_signal", maxPendingEvents: 100 },
      },
      true,
    );
    const address = {
      workflowId: "release",
      scope: "workflow" as const,
      namespace: "cursor",
      key: "repo",
    };
    const commit = store.commit(
      {
        workflowId: "release",
        idempotencyKey: "poll",
        writes: [{ address, expectedRevision: 0, value: "sha-1" }],
        emit: [
          { workflowId: "release", key: "repo", eventId: "sha-1", type: "merged", payload: {} },
        ],
      },
      actor,
    );
    const runId = commit.events[0]!.runId!;
    const batch = store.claimHandler(runId)!;
    store.completeHandler(
      {
        runId,
        fence: batch.fence,
        executionId: "handler",
        writes: [],
        emit: [],
        artifacts: [],
        approval: {
          question: "Release?",
          inputs: { sha: "sha-1" },
          states: [{ address, revision: 1 }],
        },
      },
      actor,
    );
    const actions = (db: Database) =>
      createBackupActions({
        db,
        localHostId: "local",
        daemonVersion: "test",
        now,
        assertLocalWritable: () => undefined,
      });
    const bundle = actions(source).exportBackup();
    actions(target).importBackup({ bundle });
    const restored = createWorkflowPrimitivesStore({ db: target, now });
    expect(restored.history(address)).toEqual(store.history(address));
    expect(restored.approval(runId)).toEqual(store.approval(runId));
    expect(restored.getInstance(runId)?.phase).toBe("paused");
    expect(restored.listSchedules("release")[0]).toMatchObject({ enabled: 0, enabled_at: now() });
    expect(() =>
      restored.deliver({
        workflowId: "release",
        key: "repo",
        eventId: "later",
        type: "merged",
        payload: {},
      }),
    ).toThrow("unavailable");
    expect(() =>
      restored.approve(
        runId,
        restored.approval(runId)!.revision,
        restored.approval(runId)!.snapshotDigest,
        actor,
      ),
    ).toThrow("refreshing");
    actions(target).clearPortableState();
    expect(restored.listState("release")).toHaveLength(0);
  } finally {
    source.close();
    target.close();
  }
});
