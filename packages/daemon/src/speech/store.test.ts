import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";

import { initializeDaemonDatabase } from "../db/schema";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { createSpeechStore } from "./store";

let clock = 0;

function speechStore() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  let ids = 0;
  return createSpeechStore({
    db,
    client: createLoopbackDbClient(db),
    now: () => `2026-09-05T00:00:${String(clock++).padStart(2, "0")}.000Z`,
    newId: () => `rendition-${++ids}`,
  });
}

const input = (
  overrides: Partial<Parameters<ReturnType<typeof speechStore>["insertRendition"]>[0]> = {},
) => ({
  sourceHash: "hash-1",
  sessionId: "session-1",
  sourceText: "The fix landed in store.ts:412.",
  spokenText: "The fix landed in the session store.",
  promptVersion: "v1",
  model: null,
  variant: "timeline+tools" as const,
  lookups: [{ tool: "Read", input: { file_path: "/repo/store.ts" } }],
  ...overrides,
});

test("a stored rendition reads back whole, lookups included", async () => {
  const store = speechStore();

  const stored = await store.insertRendition(input());

  expect(stored.spokenText).toBe("The fix landed in the session store.");
  expect(stored.variant).toBe("timeline+tools");
  expect(stored.lookups).toEqual([{ tool: "Read", input: { file_path: "/repo/store.ts" } }]);
  expect(stored.rating).toBeNull();
  expect(store.getRenditionByHash("hash-1")?.id).toBe(stored.id);
});

// Two listeners pressing play on the same reply at the same moment must both
// get a rendition, and it must be the same one.
test("a second insert on the same hash returns the row already there", async () => {
  const store = speechStore();

  const first = await store.insertRendition(input());
  const second = await store.insertRendition(input({ spokenText: "A different reading." }));

  expect(second.id).toBe(first.id);
  expect(second.spokenText).toBe("The fix landed in the session store.");
  expect(store.listRenditions({})).toHaveLength(1);
});

test("a rating is recorded with the moment it was given", async () => {
  const store = speechStore();
  const stored = await store.insertRendition(input());

  const rated = await store.rateRendition(stored.id, "bad");

  expect(rated?.rating).toBe("bad");
  expect(rated?.ratedAt).toBeTruthy();
});

// A timestamp with no rating reads as "judged" in the improvement loop's list,
// which it is not.
test("clearing a rating clears when it was given too", async () => {
  const store = speechStore();
  const stored = await store.insertRendition(input());
  await store.rateRendition(stored.id, "good");

  const cleared = await store.rateRendition(stored.id, null);

  expect(cleared?.rating).toBeNull();
  expect(cleared?.ratedAt).toBeNull();
});

test("rating an id that is not there reports nothing rather than inventing a row", async () => {
  const store = speechStore();

  expect(await store.rateRendition("missing", "bad")).toBeUndefined();
});

// The improvement loop works from day one off this read.
test("the list filters to the renditions a listener rejected", async () => {
  const store = speechStore();
  const bad = await store.insertRendition(input({ sourceHash: "h-bad" }));
  const good = await store.insertRendition(input({ sourceHash: "h-good" }));
  await store.insertRendition(input({ sourceHash: "h-unrated" }));
  await store.rateRendition(bad.id, "bad");
  await store.rateRendition(good.id, "good");

  expect(store.listRenditions({ rating: "bad" }).map((row) => row.id)).toEqual([bad.id]);
  expect(store.listRenditions({ rating: "unrated" })).toHaveLength(1);
  expect(store.listRenditions({})).toHaveLength(3);
});

test("the list is bounded, newest first", async () => {
  const store = speechStore();
  for (let index = 0; index < 5; index += 1) {
    await store.insertRendition(input({ sourceHash: `h-${index}` }));
  }

  const rows = store.listRenditions({ limit: 2 });

  expect(rows).toHaveLength(2);
  expect(rows[0]!.createdAt >= rows[1]!.createdAt).toBe(true);
});

// The column is written by us but derived from model tool calls; a malformed
// value must not fail the read that surfaces the rendition.
test("an unreadable lookups column degrades to 'we do not know what it read'", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const store = createSpeechStore({ db, client: createLoopbackDbClient(db) });
  const stored = await store.insertRendition(input());
  db.prepare("UPDATE speech_renditions SET lookups_json = ? WHERE id = ?").run(
    "{not json",
    stored.id,
  );

  expect(store.getRendition(stored.id)?.lookups).toEqual([]);
});
