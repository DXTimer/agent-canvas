import { expect, test } from "bun:test";
import type { SessionRecord } from "./sessions";
import { reconcileSessionPlacements, sessionHasAuthoritativePlacement } from "./sessions";

function session(hostId: string, epoch: number, updatedAt: string): SessionRecord {
  return {
    id: "duplicate-session",
    hostId,
    placement: { ownerHostId: hostId, epoch },
    contextId: "context-1",
    runtimeAdapter: "codex-cli",
    status: "running",
    title: "Duplicate",
    prompt: "test",
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt,
  };
}

test("fleet reconciliation uses placement epoch instead of last-writer-wins order", () => {
  const staleButNewerTimestamp = session("source-host", 4, "2026-08-01T01:00:00.000Z");
  const committedTarget = session("target-host", 5, "2026-08-01T00:30:00.000Z");

  expect(reconcileSessionPlacements([committedTarget, staleButNewerTimestamp])).toEqual([
    committedTarget,
  ]);
  expect(reconcileSessionPlacements([staleButNewerTimestamp, committedTarget])).toEqual([
    committedTarget,
  ]);
});

test("equal-epoch owner collisions produce one non-authoritative conflict record", () => {
  const reconciled = reconcileSessionPlacements([
    session("host-b", 3, "2026-08-01T00:00:00.000Z"),
    session("host-a", 3, "2026-08-01T00:00:00.000Z"),
  ]);

  expect(reconciled).toHaveLength(1);
  expect(reconciled[0]!.placement?.conflictingOwnerHostIds).toEqual(["host-a", "host-b"]);
  expect(sessionHasAuthoritativePlacement(reconciled[0]!)).toBe(false);
});

// ── identity preservation ────────────────────────────────────────────────────
// Reconciliation runs over the whole list on every status delta. Copying every
// record because one changed makes a single delta look like fleet-wide change
// to any consumer that keys on record identity, which is what the control
// plane's view-model caches do.

test("a record whose placement is already canonical is returned by reference", () => {
  const a = session("host-1", 2, "2026-08-01T00:00:00.000Z");
  const b = { ...session("host-2", 2, "2026-08-01T00:00:00.000Z"), id: "other-session" };

  const [first, second] = reconcileSessionPlacements([a, b]);

  expect(first).toBe(a);
  expect(second).toBe(b);
});

test("a record whose stored placement is absent or stale still gets the canonical copy", () => {
  const missing: SessionRecord = { ...session("host-1", 0, "2026-08-01T00:00:00.000Z") };
  delete (missing as { placement?: unknown }).placement;
  const [normalized] = reconcileSessionPlacements([missing]);

  expect(normalized).not.toBe(missing);
  expect(normalized!.placement).toEqual({
    ownerHostId: "host-1",
    epoch: 0,
    conflictingOwnerHostIds: undefined,
  });

  // A stored epoch that sessionPlacement coerces must be written through, not
  // mistaken for "already canonical".
  const malformed = {
    ...session("host-1", 0, "2026-08-01T00:00:00.000Z"),
    placement: { ownerHostId: "host-1", epoch: -1 },
  };
  expect(reconcileSessionPlacements([malformed])[0]).not.toBe(malformed);
});

test("a conflicted group still gets a fresh record carrying the conflict list", () => {
  const first = session("host-1", 3, "2026-08-01T00:00:00.000Z");
  const second = session("host-2", 3, "2026-08-01T00:01:00.000Z");

  const [reconciled] = reconcileSessionPlacements([first, second]);

  // Equal epoch, different owners: the winner's stored placement carries no
  // conflict list, so it is not canonical and must be copied.
  expect(reconciled).not.toBe(first);
  expect(reconciled!.placement?.conflictingOwnerHostIds).toEqual(["host-1", "host-2"]);
  expect(sessionHasAuthoritativePlacement(reconciled!)).toBe(false);

  // Re-reconciling the SAME group is identity-stable: the winner's placement is
  // now canonical for that group, so it comes back by reference. (Reconciling
  // the winner alone would correctly clear the conflict instead — the conflict
  // is a property of the group, not of the record.)
  expect(reconcileSessionPlacements([reconciled!, second])[0]).toBe(reconciled);
});

test("an empty conflict list is not treated as the same as no conflict list", () => {
  // `undefined` means no conflict was recorded; `[]` is a list that happens to
  // be empty. sessionHasAuthoritativePlacement reads this field, so collapsing
  // them would let a non-canonical record survive as a reference.
  const stored = {
    ...session("host-1", 1, "2026-08-01T00:00:00.000Z"),
    placement: { ownerHostId: "host-1", epoch: 1, conflictingOwnerHostIds: [] },
  };

  const [reconciled] = reconcileSessionPlacements([stored]);

  expect(reconciled).not.toBe(stored);
  expect(reconciled!.placement?.conflictingOwnerHostIds).toBeUndefined();
});
