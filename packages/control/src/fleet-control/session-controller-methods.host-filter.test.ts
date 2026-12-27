import assert from "node:assert/strict";
import test from "node:test";
import { openSessionsForHost } from "./session-controller-methods";

test("opening sessions from Fleet uses an explicit visible host filter", () => {
  let update: Record<string, unknown> | undefined;
  const controller = {
    state: {
      selectedId: "local-session",
      selectedSessionIds: ["local-session"],
      sessionSelectionAnchorId: "local-session",
      detailMode: "session",
    },
    store: {
      snapshot: {
        sessions: [
          { id: "local-session", hostId: "local-host" },
          { id: "remote-session", hostId: "remote-host" },
        ],
      },
    },
    setState: (next: Record<string, unknown>) => {
      update = next;
    },
    loadReviewIfNeeded: () => undefined,
  };

  openSessionsForHost(controller as never, "remote-host");

  assert.equal(update?.sessionHostFilter, "remote-host");
  assert.equal(update?.cHost, "remote-host");
  assert.equal(update?.selectedId, "remote-session");
});
