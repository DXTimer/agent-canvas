import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { LibraryManagedSkill } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { getManagedSkill, listManagedSkills, persistManagedSkill } from "./managed-skill-store";

describe("managed skill store", () => {
  test("persists the Agent Canvas-owned asset independently from placements", () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    const asset: LibraryManagedSkill = {
      id: "managed-review",
      skillId: "review",
      name: "Review",
      desc: "Review carefully.",
      revision: "abc123",
      files: ["SKILL.md"],
      ownerHostId: "host-a",
      sourceVariantIds: ["variant-a"],
      createdAt: "2026-07-16T00:00:00.000Z",
      updatedAt: "2026-07-16T00:00:00.000Z",
    };

    persistManagedSkill(db, asset);

    expect(getManagedSkill(db, "host-a", "review")).toEqual(asset);
    expect(listManagedSkills(db)).toEqual([asset]);
    db.close();
  });
});
