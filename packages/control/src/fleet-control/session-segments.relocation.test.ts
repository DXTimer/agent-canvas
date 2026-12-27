import { expect, test } from "bun:test";
import type { HostRecord, SessionRelocationOperation } from "@agent-canvas/shared";
import type { Session, Status } from "./types";
import { buildSessionSegments } from "./session-segments";

const session: Session = {
  id: "session-1",
  hostId: "target",
  contextId: "context-1",
  name: "Relocating work",
  desc: "Continue the task",
  status: "progress",
  host: "Target",
  project: "Agent Canvas",
  branch: "codex/relocation",
  tool: "Claude Code",
  time: "now",
  forked: false,
  lines: [],
};

const hosts: HostRecord[] = [
  {
    id: "source",
    name: "MacBook",
    address: "source.local",
    daemonVersion: "1",
    capabilities: [],
    lastSeen: "2026-08-21T00:00:00.000Z",
    status: "online",
  },
  {
    id: "target",
    name: "Mac Mini",
    address: "target.local",
    daemonVersion: "1",
    capabilities: [],
    lastSeen: "2026-08-21T00:00:00.000Z",
    status: "online",
  },
];

const operation = (phase: SessionRelocationOperation["phase"]): SessionRelocationOperation => ({
  id: "relocation-1",
  idempotencyKey: "key-1",
  sessionId: session.id,
  sourceHostId: "source",
  targetHostId: "target",
  basePlacementEpoch: 1,
  targetPlacementEpoch: 2,
  phase,
  message: "Moving session.",
  attempt: 0,
  createdAt: "2026-08-21T00:00:00.000Z",
  updatedAt: "2026-08-21T00:01:00.000Z",
});

const statusMeta = Object.fromEntries(
  (["input", "review", "progress", "idle", "stopped", "done", "down", "unknown"] as Status[]).map(
    (status) => [status, { glyph: "•", color: status }],
  ),
) as Record<Status, { glyph: string; color: string }>;

function build(
  phase: SessionRelocationOperation["phase"],
  sessions: Session[] = [session],
  operations: SessionRelocationOperation[] = [operation(phase)],
) {
  return buildSessionSegments({
    sessions,
    query: "",
    selectedSessionHostId: "source",
    hosts,
    sessionRelocations: operations,
    selectedId: session.id,
    selectedIds: [session.id],
    expandedGroups: {},
    detailMode: "session",
    colors: { amber: "amber", green: "green", blue: "blue", gray: "gray", red: "red" },
    statusMeta,
    toolColor: {},
    glyphStyleFor: () => "",
    selectSession: () => undefined,
    toggleGroup: () => undefined,
    togglePin: () => undefined,
  });
}

test("pins the selected same-ID session under its source host filter while relocation is active", () => {
  const model = build("transferring");
  const row = model.projectGroups[0]?.statuses[0]?.rows[0];

  expect(model.sessionsForSelectedHost.map((candidate) => candidate.id)).toEqual([session.id]);
  expect(row?.relocation).toEqual({
    label: "Moving",
    routeLabel: "MacBook → Mac Mini",
    phaseLabel: "transferring",
  });
});

test("stops pinning the session to the source host after relocation completes", () => {
  const model = build("completed");

  expect(model.sessionsForSelectedHost).toEqual([]);
  expect(model.projectGroups).toEqual([]);
});

test("pins every active relocation relevant to the filtered host, not only the selected row", () => {
  const second = { ...session, id: "session-2", name: "Another relocation" };
  const secondOperation = {
    ...operation("importing"),
    id: "relocation-2",
    sessionId: second.id,
  };
  const model = build(
    "transferring",
    [session, second],
    [operation("transferring"), secondOperation],
  );

  expect(model.sessionsForSelectedHost.map((candidate) => candidate.id).sort()).toEqual([
    "session-1",
    "session-2",
  ]);
  expect(
    model.projectGroups.flatMap((project) =>
      project.statuses.flatMap((status) => status.rows.map((row) => row.id)),
    ),
  ).toContain("session-2");
});
