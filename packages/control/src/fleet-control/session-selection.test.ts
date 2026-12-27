import { describe, expect, test } from "bun:test";
import type { Session, Status } from "./types";
import {
  buildSessionListProjection,
  groupVisibleSessions,
  orderedVisibleSessionIds,
  selectionAfterSessionClick,
  sessionStatusGroupKey,
} from "./session-selection";

const orderedIds = ["one", "two", "three", "four", "five"];

describe("session range selection", () => {
  test("a normal click starts a new single-session selection and anchor", () => {
    expect(
      selectionAfterSessionClick({
        orderedIds,
        selectedId: "two",
        selectedIds: ["two", "three"],
        anchorId: "two",
        clickedId: "four",
        shiftKey: false,
      }),
    ).toEqual({ selectedId: "four", selectedIds: ["four"], anchorId: "four" });
  });

  test("Shift-click selects the contiguous range from the anchor", () => {
    expect(
      selectionAfterSessionClick({
        orderedIds,
        selectedId: "two",
        selectedIds: ["two"],
        anchorId: "two",
        clickedId: "five",
        shiftKey: true,
      }).selectedIds,
    ).toEqual(["two", "three", "four", "five"]);
  });

  test("Shift-clicking inside the range shrinks it and clicking outside grows it again", () => {
    const shrunk = selectionAfterSessionClick({
      orderedIds,
      selectedId: "five",
      selectedIds: ["two", "three", "four", "five"],
      anchorId: "two",
      clickedId: "three",
      shiftKey: true,
    });
    expect(shrunk).toEqual({
      selectedId: "three",
      selectedIds: ["two", "three"],
      anchorId: "two",
    });

    expect(
      selectionAfterSessionClick({
        orderedIds,
        ...shrunk,
        clickedId: "four",
        shiftKey: true,
      }).selectedIds,
    ).toEqual(["two", "three", "four"]);
  });

  test("a stale anchor falls back to the focused session", () => {
    expect(
      selectionAfterSessionClick({
        orderedIds,
        selectedId: "three",
        selectedIds: ["three"],
        anchorId: "removed",
        clickedId: "five",
        shiftKey: true,
      }),
    ).toEqual({
      selectedId: "five",
      selectedIds: ["three", "four", "five"],
      anchorId: "three",
    });
  });
});

function session(id: string, project: string, status: Status, activityAt?: string): Session {
  return {
    id,
    hostId: "host-1",
    contextId: "context-1",
    name: id,
    desc: "",
    status,
    host: "local",
    project,
    branch: "main",
    tool: "codex",
    time: "now",
    activityAt,
    forked: false,
    lines: [],
  };
}

describe("session sidebar grouping", () => {
  test("includes server-backed conversation matches that do not match session metadata", () => {
    const sessions = [
      { ...session("content-hit", "Alpha", "idle"), name: "Unrelated title" },
      { ...session("miss", "Alpha", "idle"), name: "Another title" },
    ];
    const groups = groupVisibleSessions({
      sessions,
      query: "oauth",
      contentMatchIds: new Set(["content-hit"]),
    });
    expect(groups.flatMap((group) => group.statuses.flatMap((status) => status.sessions))).toEqual([
      sessions[0],
    ]);
  });

  test("groups by project then status and caps each status at five rows", () => {
    const groups = groupVisibleSessions({
      sessions: [
        ...Array.from({ length: 7 }, (_, index) =>
          session(`alpha-${index + 1}`, "Alpha", "progress"),
        ),
        session("alpha-input", "Alpha", "input"),
        session("beta-idle", "Beta", "idle"),
      ],
      query: "",
    });

    expect(groups.map((group) => group.project)).toEqual(["Alpha", "Beta"]);
    expect(groups[0]!.statuses.map((group) => group.status)).toEqual(["input", "progress"]);
    expect(groups[0]!.statuses[1]!.sessions).toHaveLength(5);
    expect(groups[0]!.statuses[1]!.hiddenCount).toBe(2);
  });

  test("expands one project/status independently and keeps a selected hidden row visible", () => {
    const sessions = Array.from({ length: 7 }, (_, index) =>
      session(`alpha-${index + 1}`, "Alpha", "progress"),
    );
    const collapsed = groupVisibleSessions({
      sessions,
      query: "",
      selectedId: "alpha-7",
    })[0]!.statuses[0]!;
    expect(collapsed.sessions.map((item) => item.id)).toContain("alpha-7");
    expect(collapsed.sessions).toHaveLength(5);

    const expanded = groupVisibleSessions({
      sessions,
      query: "",
      expandedGroups: { [sessionStatusGroupKey("Alpha", "progress")]: true },
    })[0]!.statuses[0]!;
    expect(expanded.sessions).toHaveLength(7);
    expect(expanded.hiddenCount).toBe(0);
  });
});

describe("the done section", () => {
  test("collapses to the single most recent session", () => {
    const done = groupVisibleSessions({
      sessions: [
        session("older", "Alpha", "done", "2026-08-20T10:00:00.000Z"),
        session("newest", "Alpha", "done", "2026-08-24T10:00:00.000Z"),
        session("middle", "Alpha", "done", "2026-08-22T10:00:00.000Z"),
      ],
      query: "",
    })[0]!.statuses[0]!;

    expect(done.status).toBe("done");
    expect(done.sessions.map((item) => item.id)).toEqual(["newest"]);
    // "Show 2 more" still reaches the rest.
    expect(done.count).toBe(3);
    expect(done.hiddenCount).toBe(2);
  });

  test("expands to the full list, newest first, on the same toggle every status uses", () => {
    const expanded = groupVisibleSessions({
      sessions: [
        session("older", "Alpha", "done", "2026-08-20T10:00:00.000Z"),
        session("newest", "Alpha", "done", "2026-08-24T10:00:00.000Z"),
        session("middle", "Alpha", "done", "2026-08-22T10:00:00.000Z"),
      ],
      query: "",
      expandedGroups: { [sessionStatusGroupKey("Alpha", "done")]: true },
    })[0]!.statuses[0]!;

    expect(expanded.sessions.map((item) => item.id)).toEqual(["newest", "middle", "older"]);
    expect(expanded.hiddenCount).toBe(0);
  });

  test("keeps a selected older session visible instead of the newest one", () => {
    const done = groupVisibleSessions({
      sessions: [
        session("older", "Alpha", "done", "2026-08-20T10:00:00.000Z"),
        session("newest", "Alpha", "done", "2026-08-24T10:00:00.000Z"),
      ],
      query: "",
      selectedId: "older",
    })[0]!.statuses[0]!;

    expect(done.sessions.map((item) => item.id)).toEqual(["older"]);
  });

  test("leaves every other status at the five-row cap", () => {
    const progress = groupVisibleSessions({
      sessions: Array.from({ length: 7 }, (_, index) =>
        session(`alpha-${index + 1}`, "Alpha", "progress"),
      ),
      query: "",
    })[0]!.statuses[0]!;

    expect(progress.sessions).toHaveLength(5);
  });
});

describe("pinned projects", () => {
  const sessions = [
    session("a", "Alpha", "idle"),
    session("b", "Beta", "idle"),
    session("z", "Zeta", "idle"),
  ];

  test("float to the top while everything else stays alphabetical", () => {
    const groups = groupVisibleSessions({
      sessions,
      query: "",
      pinnedProjects: new Set(["Zeta"]),
    });

    expect(groups.map((group) => group.project)).toEqual(["Zeta", "Alpha", "Beta"]);
    expect(groups.map((group) => group.pinned)).toEqual([true, false, false]);
  });

  test("order alphabetically among themselves when several are pinned", () => {
    const groups = groupVisibleSessions({
      sessions,
      query: "",
      pinnedProjects: new Set(["Zeta", "Beta"]),
    });

    expect(groups.map((group) => group.project)).toEqual(["Beta", "Zeta", "Alpha"]);
  });

  test("leave the list alphabetical when nothing is pinned", () => {
    const groups = groupVisibleSessions({ sessions, query: "" });
    expect(groups.map((group) => group.project)).toEqual(["Alpha", "Beta", "Zeta"]);
    expect(groups.every((group) => !group.pinned)).toBe(true);
  });

  test("keyboard order follows the pinned order the list renders", () => {
    expect(
      orderedVisibleSessionIds({ sessions, query: "", pinnedProjects: new Set(["Zeta"]) }),
    ).toEqual(["z", "a", "b"]);
  });
});

describe("Frequent session projection", () => {
  const sessions = [
    session("a", "Alpha", "idle"),
    session("b", "Beta", "input"),
    { ...session("c", "Beta", "idle"), name: "unique-result" },
  ];
  test("promotes once, removes empty projects, adjusts counts, and shares keyboard/range ordering", () => {
    const options = {
      sessions,
      query: "",
      frequentSessionIds: ["b", "a"],
      pinnedProjects: new Set(["Beta"]),
    };
    const list = buildSessionListProjection(options);
    expect(list.frequentSessions.map((s) => s.id)).toEqual(["b", "a"]);
    expect(list.projectGroups.map((p) => [p.project, p.count])).toEqual([["Beta", 1]]);
    expect(orderedVisibleSessionIds(options)).toEqual(["b", "a", "c"]);
    expect(
      selectionAfterSessionClick({
        orderedIds: orderedVisibleSessionIds(options),
        selectedId: "b",
        selectedIds: ["b"],
        anchorId: "b",
        clickedId: "c",
        shiftKey: true,
      }).selectedIds,
    ).toEqual(["b", "a", "c"]);
  });
  test("filters the saved working set without filling it with unrelated matches", () => {
    const list = buildSessionListProjection({
      sessions,
      query: "unique-result",
      frequentSessionIds: ["a", "b"],
    });
    expect(list.frequentSessions).toEqual([]);
    expect(list.projectGroups[0]?.statuses[0]?.sessions.map((s) => s.id)).toEqual(["c"]);
    expect(
      buildSessionListProjection({
        sessions,
        query: "oauth",
        contentMatchIds: new Set(["b"]),
        frequentSessionIds: ["a", "b"],
      }).frequentSessions.map((s) => s.id),
    ).toEqual(["b"]);
    expect(
      orderedVisibleSessionIds({ sessions, query: "", hostId: "other", frequentSessionIds: ["a"] }),
    ).toEqual([]);
  });
  test("Done members fall back into project groups rather than disappearing", () => {
    const done = { ...sessions[0], disposition: "done" as const, status: "done" as const };
    const list = buildSessionListProjection({
      sessions: [done],
      query: "",
      frequentSessionIds: ["a"],
    });
    expect(list.frequentSessions).toEqual([]);
    expect(list.projectGroups[0]?.count).toBe(1);
  });
});
