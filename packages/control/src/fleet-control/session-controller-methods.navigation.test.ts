import { describe, expect, test } from "bun:test";
import { orderedIds, selectSession, moveSel } from "./session-controller-methods";
import type { Session, State } from "./types";
import { createInitialFleetState } from "./initial-state";

function session(id: string, hostId: string, name: string): Session {
  return {
    id,
    hostId,
    contextId: `${id}-context`,
    name,
    desc: "",
    host: hostId,
    project: "project",
    branch: "main",
    tool: "claude",
    time: "now",
    status: "progress",
    forked: false,
    lines: [],
  };
}

describe("session keyboard ordering", () => {
  test("uses the Sessions host filter instead of the composer host", () => {
    const sessions = [
      session("local-one", "local", "one"),
      session("local-two", "local", "two"),
      session("remote-one", "remote", "three"),
    ];
    const controller = {
      currentSessions: () => sessions,
      state: {
        query: "",
        selectedId: "local-one",
        sessionExpandedGroups: {},
        sessionHostFilter: "",
        cHost: "remote",
      },
    };

    expect(orderedIds(controller)).toEqual(["local-one", "remote-one", "local-two"]);

    controller.state.sessionHostFilter = "local";
    expect(orderedIds(controller)).toEqual(["local-one", "local-two"]);
  });
});

test("intentional openings include keyboard and external selection but ignore reselect and Shift-click", () => {
  const visits: string[] = [];
  const rows = [session("a", "local", "A"), session("b", "local", "B")];
  const controller = {
    state: createInitialFleetState("sessions", "a"),
    store: { snapshot: { sessionRelocations: [] } },
    currentSessions: () => rows,
    setState(this: { state: State }, update: object) {
      this.state = { ...this.state, ...update };
    },
    onIntentionalSessionOpen(id: string) {
      visits.push(id);
    },
    loadReviewIfNeeded() {},
  } as unknown as Parameters<typeof selectSession>[0];
  selectSession(controller, "a");
  selectSession(controller, "b", true);
  expect(visits).toEqual([]);
  selectSession(controller, "a");
  moveSel(controller, 1);
  moveSel(controller, 1);
  expect(visits).toEqual(["a", "b"]);
  controller.state.view = "projects";
  selectSession(controller, "b");
  expect(visits).toEqual(["a", "b", "b"]);
});
