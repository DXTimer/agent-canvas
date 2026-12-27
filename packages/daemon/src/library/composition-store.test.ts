import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { LibraryPreset, LibrarySetup } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import {
  getLibraryPreset,
  getLibrarySetup,
  listLibraryPresets,
  listLibrarySetups,
  persistLibraryPreset,
  persistLibrarySetup,
} from "./composition-store";

describe("library composition store", () => {
  test("round-trips reference-only setups and presets", () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    const setup: LibrarySetup = {
      id: "setup-a",
      name: "Codex global",
      target: { hostId: "host-a", harness: "codex", scope: "global" },
      items: [{ kind: "skill", assetId: "managed-review" }],
      appliedItems: [],
      status: "draft",
      createdAt: "2026-07-16T00:00:00.000Z",
      updatedAt: "2026-07-16T00:00:00.000Z",
    };
    const preset: LibraryPreset = {
      id: "preset-a",
      ownerHostId: "host-a",
      name: "Review",
      color: "#4493f8",
      desc: "Review tools",
      items: [{ kind: "skill", assetId: "managed-review" }],
      target: { harness: "codex", scope: "global" },
      createdAt: "2026-07-16T00:00:00.000Z",
      updatedAt: "2026-07-16T00:00:00.000Z",
    };

    persistLibrarySetup(db, setup);
    persistLibraryPreset(db, preset);

    expect(getLibrarySetup(db, setup.id)).toEqual(setup);
    expect(getLibraryPreset(db, preset.id)).toEqual(preset);
    expect(listLibrarySetups(db)).toEqual([setup]);
    expect(listLibraryPresets(db)).toEqual([preset]);
    db.close();
  });
});
