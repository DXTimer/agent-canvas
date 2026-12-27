import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { ensureDefaultCanvas } from "./canvas-store-queries";

function database() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  return db;
}

test("ensuring the default canvas writes once, then reads", () => {
  // Four of the seven callers are reads — listing canvases, loading a document,
  // asking the AI, composing context. As an unconditional upsert every one of
  // them took a write lock to insert nothing.
  const db = database();
  let writes = 0;
  const counting = {
    prepare(sql: string) {
      if (/^\s*insert/iu.test(sql)) writes += 1;
      return db.prepare(sql);
    },
  };

  ensureDefaultCanvas(counting as never, "canvas-1", "2026-08-31T00:00:00.000Z");
  expect(writes).toBe(1);

  for (let i = 0; i < 5; i++) {
    ensureDefaultCanvas(counting as never, "canvas-1", "2026-08-31T00:01:00.000Z");
  }
  expect(writes).toBe(1);
  db.close();
});

test("the row is recreated if it goes away", () => {
  // A clean backup restore replaces metadata wholesale, which is why this stays
  // a lookup rather than a flag set once per process.
  const db = database();
  ensureDefaultCanvas(db, "canvas-1", "2026-08-31T00:00:00.000Z");
  db.prepare("DELETE FROM canvases WHERE id = ?").run("canvas-1");

  ensureDefaultCanvas(db, "canvas-1", "2026-08-31T00:02:00.000Z");

  expect(db.prepare("SELECT title FROM canvases WHERE id = ?").get("canvas-1")).toEqual({
    title: "Local canvas",
  });
  db.close();
});

test("an existing canvas is never retitled by the ensure", () => {
  const db = database();
  ensureDefaultCanvas(db, "canvas-1", "2026-08-31T00:00:00.000Z");
  db.prepare("UPDATE canvases SET title = ? WHERE id = ?").run("Renamed", "canvas-1");

  ensureDefaultCanvas(db, "canvas-1", "2026-08-31T00:03:00.000Z");

  expect(db.prepare("SELECT title FROM canvases WHERE id = ?").get("canvas-1")).toEqual({
    title: "Renamed",
  });
  db.close();
});
