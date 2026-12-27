import assert from "node:assert/strict";
import test from "node:test";
import { HOST_OFFLINE_MS, STALE_MS } from "@agent-canvas/shared";
import { host, now, session } from "./view-model-test-fixtures";
import { finishSessionVM, toSessionCoreVM } from "./view-models";

// The hazard this file exists for: `toSessionCoreVM` is memoized on its inputs,
// so any field that secretly depends on the clock but is computed in the core
// would freeze at whatever it was when the core was built — a session stuck on
// "progress" forever, or a dead host still reading live. Nothing else would
// fail; the derivation is silently wrong.
//
// Each test builds ONE core and calls `finishSessionVM` at two instants. If a
// clock-dependent field ever migrates into the core, these stop flipping.

test("an attached session becomes unknown once provider activity is stale, off one core", () => {
  const record = session({
    status: "running",
    runtimeAttachment: { state: "attached", recoverable: true },
    updatedAt: new Date(now).toISOString(),
  });
  const core = toSessionCoreVM(record, "local", undefined);
  // Local, so deriveMachineStatus pins it live and the only clock transition in
  // play is staleness — otherwise the host goes offline at 30s and "down" wins
  // long before "idle" at 90s.
  const live = host({ reachableVia: "local" });

  assert.equal(finishSessionVM(core, record, live, now).status, "progress");
  assert.equal(finishSessionVM(core, record, live, now + STALE_MS + 1_000).status, "unknown");
});

test("a session turns down once its host stops heartbeating, off one core", () => {
  const record = session({
    status: "running",
    runtimeAttachment: { state: "attached", recoverable: true },
  });
  const core = toSessionCoreVM(record, "local", undefined);
  // A remote host, so its status is derived from lastSeen rather than pinned live.
  const remote = host({ id: "host-1", reachableVia: "tailscale" });

  assert.notEqual(finishSessionVM(core, record, remote, now).status, "down");
  assert.equal(finishSessionVM(core, record, remote, now + HOST_OFFLINE_MS + 1_000).status, "down");
});

test("the creation-age label advances off one core", () => {
  const record = session({
    createdAt: new Date(now - 5_000).toISOString(),
    updatedAt: new Date(now).toISOString(),
  });
  const core = toSessionCoreVM(record, "local", undefined);

  const early = finishSessionVM(core, record, host(), now + 5_000).time;
  const later = finishSessionVM(core, record, host(), now + 600_000).time;

  assert.equal(early, "10s");
  assert.equal(later, "10m");
});

test("workingLabel tracks the recomputed status, not the core", () => {
  const record = session({
    status: "running",
    runtimeAttachment: { state: "attached", recoverable: true },
  });
  const core = toSessionCoreVM(record, "local", undefined);
  const live = host({ reachableVia: "local" });

  assert.equal(finishSessionVM(core, record, live, now).workingLabel, "active");
  assert.equal(finishSessionVM(core, record, live, now + STALE_MS + 1_000).workingLabel, undefined);
});

test("the data half is stable across instants", () => {
  // The other side of the contract: everything that is NOT clock-derived must
  // be identical between two finishes, and shared by reference from the core.
  const record = session({ title: "Stable" });
  const core = toSessionCoreVM(record, "local", undefined);

  const first = finishSessionVM(core, record, host(), now);
  const second = finishSessionVM(core, record, host(), now + STALE_MS + 1_000);

  assert.equal(first.name, second.name);
  assert.equal(first.desc, second.desc);
  assert.equal(first.host, second.host);
  assert.equal(first.project, second.project);
  assert.equal(first.activityAt, second.activityAt);
  assert.equal(first.lines, second.lines, "lines must be shared, not rebuilt per finish");
  assert.equal(first.pullRequests, second.pullRequests);
});
