import { describe, expect, test } from "bun:test";
import { buildCommandPaletteModel } from "./command-palette-model";
import type { State, Status } from "./types";

const statusMeta = Object.fromEntries(
  ["starting", "running", "needs_attention", "finished", "failed", "stopped"].map((status) => [
    status,
    { glyph: "-", color: "gray" },
  ]),
) as Record<Status, { glyph: string; color: string }>;

describe("command palette integration attention", () => {
  test("opens Sources for a host-scoped authorization alert", () => {
    const opened: string[] = [];
    const items = buildCommandPaletteModel({
      state: { paletteQ: "authorize", paletteIndex: 0 } as State,
      projects: [],
      sessions: [],
      machines: [],
      attention: [
        {
          id: "authorization-alert",
          hostId: "host-1",
          type: "approval_needed",
          severity: "normal",
          title: "Authorize PostgreSQL on this host",
          createdAt: "2026-07-18T01:00:00.000Z",
          state: "open",
        },
      ],
      colors: { red: "red", amber: "amber" },
      statusMeta,
      monoFont: "monospace",
      setView: (view) => opened.push(view),
      newSession: () => undefined,
      openAddProject: () => undefined,
      openRegisterMachine: () => undefined,
      selectProject: () => undefined,
      selectSession: () => opened.push("session"),
      openSessionsForHost: () => undefined,
    });

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      label: "Authorize PostgreSQL on this host",
      desc: "host-1",
      cat: "attention",
    });
    items[0]!.run();
    expect(opened).toEqual(["sources"]);
  });
});
