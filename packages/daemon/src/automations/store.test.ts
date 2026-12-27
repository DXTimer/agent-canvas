import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrateAutomations } from "../db/automations-migration";
import { createAutomationStore } from "./store";
import type { AutomationDefinition } from "@agent-canvas/shared";

test("atomic occurrence reservation advances once, snapshots settings and skips late runs", () => {
  const db = new Database(":memory:");
  migrateAutomations(db);
  const store = createAutomationStore(db);
  const definition: AutomationDefinition = {
    id: "a",
    hostId: "local",
    revision: 1,
    status: "active",
    starts: 0,
    name: "Check",
    prompt: "Original prompt",
    target: { kind: "heartbeat", sessionId: "s" },
    schedule: { kind: "interval", everyMs: 600_000, anchorAt: "2026-01-01T00:00:00.000Z" },
    nextRunAt: "2026-01-01T00:10:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  store.save(definition);
  const [late] = store.reserveDue("2026-01-01T00:15:00.000Z");
  expect(late?.state).toBe("skipped");
  expect(store.get("a").nextRunAt).toBe("2026-01-01T00:20:00.000Z");
  expect(store.reserveDue("2026-01-01T00:15:00.000Z")).toHaveLength(0);
  store.save({
    ...store.get("a"),
    prompt: "Changed",
    revision: 2,
    missedRuns: { policy: "latest" },
  });
  const [catchup] = store.reserveDue("2026-01-01T00:27:00.000Z");
  expect(catchup?.state).toBe("queued");
  expect(store.run(late!.id).definition.prompt).toBe("Original prompt");
  store.save({ ...store.get("a"), status: "paused" });
  const before = store.get("a").nextRunAt;
  store.reserveManual("a", "2026-01-01T00:28:00.000Z");
  expect(store.get("a").nextRunAt).toBe(before);
  db.close();
});

test("missed one-time occurrences complete atomically and older stranded schedules are repaired", () => {
  const db = new Database(":memory:");
  migrateAutomations(db);
  const store = createAutomationStore(db);
  const at = "2026-01-01T00:01:00.000Z";
  const a: AutomationDefinition = {
    id: "once",
    hostId: "local",
    revision: 1,
    status: "active",
    starts: 0,
    name: "Once",
    prompt: "Check",
    target: { kind: "heartbeat", sessionId: "s" },
    schedule: { kind: "once", at },
    nextRunAt: at,
    createdAt: at,
    updatedAt: at,
  };
  store.save(a);
  const [skipped] = store.reserveDue("2026-01-01T00:03:00.000Z");
  expect(skipped?.state).toBe("skipped");
  expect(store.get(a.id).status).toBe("completed");
  expect(store.get(a.id).nextRunAt).toBeUndefined();
  expect(store.reserveDue("2026-01-01T00:03:01.000Z")).toEqual([]);
  store.save({ ...store.get(a.id), status: "active" });
  store.reserveDue("2026-01-01T00:04:00.000Z");
  expect(store.get(a.id).status).toBe("completed");
  store.save({ ...a, id: "admitted" });
  const [admitted] = store.reserveDue("2026-01-01T00:01:20.000Z");
  expect(admitted?.state).toBe("queued");
  store.reserveDue("2026-01-01T00:04:00.000Z");
  expect(store.get("admitted").status).toBe("active");
  db.close();
});
