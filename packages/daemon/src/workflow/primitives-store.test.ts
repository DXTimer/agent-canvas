import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateWorkflowPrimitives } from "../db/workflow-primitives-migration";
import { createWorkflowPrimitivesStore, primitiveDigest, primitiveJson } from "./primitives-store";
import type {
  WorkflowPrimitiveDeclarations,
  WorkflowStateAddress,
  WorkflowApprovalSnapshot,
} from "@agent-canvas/shared";

const ACTOR = { kind: "human", id: "operator" } as const;
const declarations: WorkflowPrimitiveDeclarations = {
  state: [
    { namespace: "cursor", scope: "workflow", schema: { type: "string" } },
    { namespace: "plan", scope: "run", schema: { type: "string" } },
  ],
  events: [
    {
      type: "merged",
      schema: {
        type: "object",
        properties: { sha: { type: "string" } },
        required: ["sha"],
        additionalProperties: false,
      },
    },
  ],
  schedules: [],
  admission: { kind: "start_or_signal", maxPendingEvents: 100 },
};
const address: WorkflowStateAddress = {
  workflowId: "release",
  scope: "workflow",
  namespace: "cursor",
  key: "repo/main",
};
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
function fixture(file = ":memory:") {
  const db = new Database(file);
  db.exec("CREATE TABLE workflow_restore_markers(id TEXT PRIMARY KEY,created_at TEXT NOT NULL)");
  migrateWorkflowPrimitives(db);
  let clock = "2026-09-22T00:00:00.000Z";
  const store = createWorkflowPrimitivesStore({ db, now: () => clock });
  store.install("release", 1, declarations, true);
  cleanups.push(() => db.close());
  const event = (id: string) => ({
    workflowId: "release",
    key: "repo/main",
    eventId: id,
    type: "merged",
    payload: { sha: id },
  });
  const consume = (runId: string) => {
    const batch = store.claimHandler(runId)!;
    return store.commit(
      {
        workflowId: "release",
        idempotencyKey: batch.fence,
        writes: [],
        emit: [],
        acknowledge: { runId, fence: batch.fence, throughSequence: batch.throughSequence },
      },
      ACTOR,
    );
  };
  return {
    db,
    store,
    event,
    consume,
    setClock: (value: string) => {
      clock = value;
    },
  };
}

describe("durable workflow primitives", () => {
  test("explicit closure preserves failed history and resumes every unprocessed event once", () => {
    const { store, event } = fixture();
    const original = store.deliver(event("1")).runId!;
    store.finish(original, "failed");
    store.deliver(event("2"));
    expect(store.listInstances("release")).toHaveLength(1);
    expect(() => store.closeAndResumeBacklog(original, ACTOR, "")).toThrow();
    store.closeAndResumeBacklog(
      original,
      ACTOR,
      "Confirmed external effects reconciled; proceed with queued changes",
    );
    expect(store.getInstance(original)?.phase).toBe("closed");
    const next = store.listInstances("release").find((run) => run.runId !== original)!;
    expect(store.inbox(next.runId).map((item) => item.eventId)).toEqual(["1", "2"]);
    expect(() => store.closeAndResumeBacklog(original, ACTOR, "Again")).toThrow();
    expect(store.deliver(event("3")).runId).toBe(next.runId);
    expect(store.listInstances("release")).toHaveLength(2);
  });
  test("webhook receipts deduplicate atomically and authored keys cannot split one entity", () => {
    const { store, event } = fixture();
    store.install(
      "release",
      2,
      {
        ...declarations,
        admission: {
          ...declarations.admission,
          entityKey: { kind: "literal", value: "fixed-repo/main" },
        },
      },
      true,
    );
    const receipt = store.deliverIngress("dispatch-1", event("sha-1"));
    expect(store.ingressReceipt("dispatch-1")).toEqual(receipt);
    expect(
      store.deliverIngress("dispatch-1", { ...event("sha-1"), key: "caller-cannot-split" }),
    ).toEqual(receipt);
    expect(store.deliver(event("sha-2")).runId).toBe(receipt.runId);
    expect(store.inbox(receipt.runId!)).toHaveLength(2);
    expect(() => store.deliverIngress("dispatch-1", event("sha-3"))).toThrow("different");
    expect(store.inbox(receipt.runId!)).toHaveLength(2);
  });
  test("failure preserves the active handler fence and backlog until explicit audited resumption", () => {
    const { store, event } = fixture();
    const runId = store.deliver(event("sha-1")).runId!;
    const batch = store.claimHandler(runId)!;
    store.finish(runId, "failed", "Inspect the original handler before resuming.");
    expect(store.getInstance(runId)).toMatchObject({
      phase: "paused",
      handlerFence: batch.fence,
      diagnostic: "Inspect the original handler before resuming.",
    });
    expect(store.deliver(event("sha-2")).runId).toBeUndefined();
    expect(store.backlog("release", "repo/main")).toHaveLength(1);
    expect(store.listInstances("release")).toHaveLength(1);
    expect(() => store.resume(runId, { kind: "agent", id: "handler" })).toThrow("human");
    store.resume(runId, ACTOR, "Reconciled handler receipt");
    expect(store.getInstance(runId)).toMatchObject({
      phase: "planning",
      handlerFence: batch.fence,
    });
    expect(store.inbox(runId)).toHaveLength(2);
  });
  test("commits cursor and delivery together, with CAS, deduplication, and immutable history", () => {
    const { db, store, event } = fixture();
    const input = {
      workflowId: "release",
      idempotencyKey: "poll-1",
      writes: [{ address, expectedRevision: 0, value: "sha-1" }],
      emit: [event("sha-1")],
    };
    const result = store.commit(input, ACTOR);
    expect(store.commit(input, ACTOR)).toEqual(result);
    expect(store.readState(address)?.revision).toBe(1);
    expect(store.listInstances("release")).toHaveLength(1);
    expect(store.history(address)[0]?.actor).toEqual(ACTOR);
    expect(() =>
      store.commit({ ...input, idempotencyKey: "poll-2", emit: [event("sha-2")] }, ACTOR),
    ).toThrow("revision changed");
    expect(store.inbox(result.events[0]!.runId!)).toHaveLength(1);
    expect(() => db.exec("DELETE FROM workflow_state_history")).toThrow("immutable");
    expect(() =>
      store.commit(
        { ...input, writes: [{ address, expectedRevision: 0, value: "different" }] },
        ACTOR,
      ),
    ).toThrow("different data");
  });
  test("rolls back all writes when event validation fails", () => {
    const { store, event } = fixture();
    expect(() =>
      store.commit(
        {
          workflowId: "release",
          idempotencyKey: "bad",
          writes: [{ address, expectedRevision: 0, value: "sha" }],
          emit: [{ ...event("bad"), payload: { sha: 5 } }],
        },
        ACTOR,
      ),
    ).toThrow();
    expect(store.readState(address)).toBeUndefined();
    expect(store.listInstances("release")).toHaveLength(0);
  });
  test("reserves one root for five distinct merges and fences concurrent handlers", () => {
    const { store, event } = fixture();
    const receipts = [1, 2, 3, 4, 5].map((i) => store.deliver(event(String(i))));
    const runId = receipts[0]!.runId!;
    expect(new Set(receipts.map((item) => item.runId)).size).toBe(1);
    const batch = store.claimHandler(runId, 60_000, 3)!;
    expect(batch.events).toHaveLength(3);
    expect(store.claimHandler(runId)).toBeUndefined();
    expect(store.deliver(event("1"))).toEqual(receipts[0]!);
    store.commit(
      {
        workflowId: "release",
        idempotencyKey: "handled",
        writes: [],
        emit: [],
        acknowledge: { runId, fence: batch.fence, throughSequence: batch.throughSequence },
      },
      ACTOR,
    );
    expect(store.inbox(runId).map((item) => item.eventId)).toEqual(["4", "5"]);
    expect(() =>
      store.commit(
        {
          workflowId: "release",
          idempotencyKey: "stale-handler",
          writes: [],
          emit: [],
          acknowledge: { runId, fence: batch.fence, throughSequence: batch.throughSequence },
        },
        ACTOR,
      ),
    ).toThrow("lease");
  });
  test("approval races freeze exactly one plan and hold later merges for the next release", () => {
    const { store, event, consume } = fixture();
    const first = store.deliver(event("1"));
    const runId = first.runId!;
    consume(runId);
    let snapshot: WorkflowApprovalSnapshot = {
      inputs: { sha: "1" },
      states: [],
      artifacts: [],
      throughSequence: first.sequence,
    };
    const old = store.publishApproval(runId, "Release?", snapshot);
    const second = store.deliver(event("2"));
    expect(store.approval(runId)?.status).toBe("refreshing");
    expect(() => store.approve(runId, old.revision, old.snapshotDigest, ACTOR)).toThrow(
      "Approval changed",
    );
    consume(runId);
    snapshot = { ...snapshot, inputs: { sha: "2" }, throughSequence: second.sequence };
    const current = store.publishApproval(runId, "Release?", snapshot);
    expect(current.id).toBe(old.id);
    expect(() =>
      store.approve(runId, current.revision, current.snapshotDigest, {
        kind: "agent",
        id: "agent",
      }),
    ).toThrow("human");
    store.approve(runId, current.revision, current.snapshotDigest, ACTOR);
    expect(store.deliver(event("3")).runId).toBeUndefined();
    expect(store.listInstances("release")).toHaveLength(1);
    expect(store.getInstance(runId)?.snapshot?.inputs).toEqual({ sha: "2" });
    store.finish(runId, "succeeded");
    const next = store.listInstances("release").find((item) => item.runId !== runId)!;
    expect(store.inbox(next.runId).map((item) => item.eventId)).toEqual(["3"]);
  });
  test("manual edits invalidate dependent plans and frozen snapshots remain immutable", () => {
    const { store, event, consume } = fixture();
    store.commit(
      {
        workflowId: "release",
        idempotencyKey: "initial",
        writes: [{ address, expectedRevision: 0, value: "1" }],
        emit: [],
      },
      ACTOR,
    );
    const first = store.deliver(event("1"));
    consume(first.runId!);
    store.publishApproval(first.runId!, "Release?", {
      inputs: {},
      states: [{ address, revision: 1 }],
      artifacts: [],
      throughSequence: first.sequence,
    });
    store.commit(
      {
        workflowId: "release",
        idempotencyKey: "edit",
        writes: [{ address, expectedRevision: 1, value: "2" }],
        emit: [],
        reason: "Repair cursor",
      },
      ACTOR,
    );
    expect(store.approval(first.runId!)?.status).toBe("refreshing");
    expect(store.inbox(first.runId!)[0]?.type).toBe("workflow.state.changed");
    expect(store.history(address)[1]?.reason).toBe("Repair cursor");
  });
  test("expired handlers need explicit reconciliation; elapsed days do not create a new root", () => {
    const { store, event, setClock } = fixture();
    const runId = store.deliver(event("1")).runId!;
    const batch = store.claimHandler(runId)!;
    setClock("2026-10-22T00:00:00.000Z");
    expect(store.deliver(event("2")).runId).toBe(runId);
    expect(store.claimHandler(runId)).toBeUndefined();
    expect(() => store.renewHandler(runId, batch.fence)).toThrow("lease");
    store.recoverHandler(runId, batch.fence, ACTOR);
    expect(store.claimHandler(runId)?.events).toHaveLength(2);
  });
  test("state, inboxes and approval snapshots survive a database reopen", () => {
    const directory = mkdtempSync(join(tmpdir(), "workflow-primitives-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, "state.sqlite");
    const { store, event, consume } = fixture(path);
    const first = store.deliver(event("1"));
    consume(first.runId!);
    const before = store.publishApproval(first.runId!, "Ship?", {
      inputs: { sha: "1" },
      states: [],
      artifacts: [],
      throughSequence: first.sequence,
    });
    const second = new Database(path);
    cleanups.push(() => second.close());
    const reopened = createWorkflowPrimitivesStore({ db: second });
    expect(reopened.approval(first.runId!)).toEqual(before);
    expect(reopened.deliver(event("2")).runId).toBe(first.runId);
    expect(store.approval(first.runId!)?.status).toBe("refreshing");
  });
  test("refuses schema reinterpretation and non-JSON state", () => {
    const { store } = fixture();
    expect(() =>
      store.install("release", 2, {
        ...declarations,
        state: [{ namespace: "cursor", scope: "workflow", schema: { type: "number" } }],
      }),
    ).toThrow("new namespace");
    expect(() => primitiveJson({ value: undefined })).toThrow("JSON");
    expect(() => primitiveJson(new Date())).toThrow("JSON");
    expect(primitiveDigest({ a: 1, b: 2 })).toBe(primitiveDigest({ b: 2, a: 1 }));
  });
});
