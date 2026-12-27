import { expect, test } from "bun:test";
import type { ApprovalLifecycleRecord, RuntimeEvent } from "@agent-canvas/shared";
import { approvalRecordFromEvent, mergeApprovalRecords } from "./approval-lifecycle-model";
import {
  appendRuntimeEventSnapshot,
  emptyFleetSnapshot,
  seedRuntimeEventsSnapshot,
} from "./fleet-snapshot-state";
import { deriveSessionTimeline } from "./session-timeline-model";

const record = (
  id: string,
  sequence = 1,
  state: ApprovalLifecycleRecord["state"] = "pending",
): ApprovalLifecycleRecord => ({
  approvalId: id,
  bindingId: "binding-1",
  sessionId: "s1",
  providerInstanceId: "codex",
  providerKind: "codex-cli",
  requestId: "reused-native-id",
  tool: "write",
  requestedAt: "2026-09-13T00:00:00.000Z",
  sequence,
  state,
});
const event = (approval: ApprovalLifecycleRecord): RuntimeEvent => ({
  type: approval.state === "resolved" ? "approval_resolved" : "approval_updated",
  sessionId: approval.sessionId,
  providerInstanceId: approval.providerInstanceId,
  providerKind: approval.providerKind,
  timestamp: approval.requestedAt,
  approval,
});

test("late replay and duplicate SSE never resurrect resolved or uncertain occurrences", () => {
  const resolved = {
    ...record("a", 5, "resolved"),
    decision: "allow" as const,
    resolvedAt: "2026-09-13T00:01:00.000Z",
  };
  let snapshot = appendRuntimeEventSnapshot(emptyFleetSnapshot, event(resolved), 5);
  snapshot = seedRuntimeEventsSnapshot(snapshot, "s1", [], 2, true, [record("a"), record("b", 2)]);
  snapshot = appendRuntimeEventSnapshot(snapshot, event(record("a")), 1);
  snapshot = appendRuntimeEventSnapshot(snapshot, event(resolved), 5);
  expect(snapshot.approvalLifecycles?.s1).toEqual([resolved, record("b", 2)]);
  expect(
    deriveSessionTimeline(
      snapshot.runtimeEvents.s1,
      undefined,
      snapshot.approvalLifecycles?.s1,
    ).pendingApprovals.map((approval) => approval.approvalId),
  ).toEqual(["b"]);
  const unknown = record("b", 6, "delivery_unknown");
  snapshot = appendRuntimeEventSnapshot(snapshot, event(unknown), 6);
  snapshot = seedRuntimeEventsSnapshot(snapshot, "s1", [], 2, true, [record("a"), record("b", 2)]);
  expect(snapshot.approvalLifecycles?.s1).toEqual([resolved, unknown]);
});

test("reused native request IDs on different occurrences remain independent", () => {
  const records = mergeApprovalRecords([record("a", 3, "resolved")], [record("b", 4)]);
  expect(records).toHaveLength(2);
  expect(
    deriveSessionTimeline([], new Set(["reused-native-id"]), records).pendingApprovals,
  ).toEqual([record("b", 4)]);
});

test("legacy/unsequenced requests and cross-session envelopes cannot mint actionable state", () => {
  const legacy: RuntimeEvent = {
    type: "approval_request",
    sessionId: "s1",
    providerInstanceId: "codex",
    providerKind: "codex-cli",
    timestamp: record("a").requestedAt,
    requestId: "native",
    tool: "write",
  };
  expect(approvalRecordFromEvent(legacy, 1)).toBeUndefined();
  expect(approvalRecordFromEvent({ ...event(record("a")), sessionId: "other" }, 1)).toBeUndefined();
  const snapshot = appendRuntimeEventSnapshot(emptyFleetSnapshot, {
    ...legacy,
    approvalId: "a",
    bindingId: "b",
  });
  expect(snapshot.approvalLifecycles?.s1).toBeUndefined();
  expect(deriveSessionTimeline([legacy]).pendingApprovals).toEqual([]);
});
