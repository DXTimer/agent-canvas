import { strict as assert } from "node:assert";
import test from "node:test";
import type { HostRecord, SessionRecord, SessionRelocationOperation } from "@agent-canvas/shared";
import { buildSessionRelocationViewModel } from "./session-relocation-model";

const source: HostRecord = {
  id: "source",
  name: "Source",
  address: "source.local",
  daemonVersion: "1",
  capabilities: [],
  lastSeen: "2026-08-21T00:00:00.000Z",
  status: "online",
  reachableVia: "local",
};

const target = (overrides: Partial<HostRecord> = {}): HostRecord => ({
  id: "target",
  name: "Target",
  address: "target.local",
  daemonVersion: "1",
  capabilities: [],
  lastSeen: "2026-08-21T00:00:00.000Z",
  status: "online",
  pairing: { state: "paired", lastSeen: "2026-08-21T00:00:00.000Z", address: "target.local" },
  ...overrides,
});

const session = (overrides: Partial<SessionRecord> = {}): SessionRecord => ({
  id: "session-1",
  hostId: "source",
  placement: { ownerHostId: "source", epoch: 3 },
  contextId: "ctx-1",
  runtimeAdapter: "codex-cli",
  status: "running",
  title: "Work",
  prompt: "continue",
  createdAt: "2026-08-21T00:00:00.000Z",
  updatedAt: "2026-08-21T00:00:00.000Z",
  ...overrides,
});

const operation = (
  overrides: Partial<SessionRelocationOperation> = {},
): SessionRelocationOperation => ({
  id: "relocation-1",
  idempotencyKey: "key-1",
  sessionId: "session-1",
  sourceHostId: "source",
  targetHostId: "target",
  basePlacementEpoch: 3,
  targetPlacementEpoch: 4,
  phase: "preflight",
  message: "Relocation staged for preflight.",
  attempt: 0,
  createdAt: "2026-08-21T00:00:00.000Z",
  updatedAt: "2026-08-21T00:00:00.000Z",
  ...overrides,
});

test("relocation model offers only eligible target hosts and reports preflight continuity", () => {
  const model = buildSessionRelocationViewModel({
    session: session(),
    hosts: [source, target(), target({ id: "offline", status: "offline" })],
    operations: [],
  });

  assert.equal(model.canStart, true);
  assert.equal(model.hostOptions[0].disabled, false);
  assert.equal(model.hostOptions[1].disabled, true);
  assert.match(model.continuityLabel, /Exact when compatible/);
});

test("relocation model exposes progress, exact continuity, completion ownership, and retry failure state", () => {
  const active = buildSessionRelocationViewModel({
    session: session(),
    hosts: [source, target()],
    operations: [
      operation({ phase: "transferring", checkpointRef: "checkpoint-1", continuityMode: "exact" }),
    ],
  });
  assert.equal(active.active, true);
  assert.equal(active.progress, 3);
  assert.equal(active.continuityLabel, "Exact provider continuity");
  assert.match(active.sourceHost, /Source/);
  assert.match(active.targetHost, /Target/);
  assert.match(active.routeLabel, /Source.*→.*Target/);

  const failed = buildSessionRelocationViewModel({
    session: session(),
    hosts: [source, target()],
    operations: [
      operation({
        phase: "failed",
        error: "target import refused",
        rollbackError: "resume delayed",
      }),
    ],
  });
  assert.equal(failed.retryable, true);
  assert.match(failed.rollbackLabel, /Rollback incomplete/);
  assert.equal(failed.failureDetail, "target import refused");

  const uncertainCommit = buildSessionRelocationViewModel({
    session: session(),
    hosts: [source, target()],
    operations: [operation({ phase: "committing", message: "Commit receipt timed out." })],
  });
  assert.equal(uncertainCommit.active, true);
  assert.equal(uncertainCommit.retryable, true);

  const completed = buildSessionRelocationViewModel({
    session: session({ hostId: "target", placement: { ownerHostId: "target", epoch: 4 } }),
    hosts: [source, target()],
    operations: [operation({ phase: "completed", committedAt: "2026-08-21T00:01:00.000Z" })],
  });
  assert.match(completed.authoritativeHost, /Target/);
});

test("relocation model explains unavailable target hosts and stale ownership", () => {
  const unavailable = buildSessionRelocationViewModel({
    session: session(),
    hosts: [
      source,
      target({ status: "offline" }),
      target({
        id: "readonly",
        pairing: {
          state: "paired",
          lastSeen: "2026-08-21T00:00:00.000Z",
          address: "readonly.local",
          readOnly: true,
        },
      }),
    ],
    operations: [],
  });
  assert.equal(unavailable.canStart, false);
  assert.match(unavailable.unavailableReason, /No eligible target hosts/);

  const stale = buildSessionRelocationViewModel({
    session: session({
      placement: { ownerHostId: "source", epoch: 3, conflictingOwnerHostIds: ["source", "target"] },
    }),
    hosts: [source, target()],
    operations: [],
  });
  assert.equal(stale.canStart, false);
  assert.match(stale.unavailableReason, /no authoritative owner/i);
});
