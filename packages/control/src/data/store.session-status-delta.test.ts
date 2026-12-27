import { expect, test } from "bun:test";
import type { SessionRecord } from "@agent-canvas/shared";
import { FleetStore } from "./store";

// A `session_status` delta replaces this client's copy of a session outright.
// `transport` and `runtimeAttachment` are derived by the daemon's read model
// rather than stored on the row, so a delta emitted from a raw row used to
// delete both — and `live` is gated on `runtimeAttachment.state === "attached"`,
// which is what turned the session's terminal into a read-only replay pane the
// moment an agent asked a question.

const attached = (overrides: Partial<SessionRecord> = {}): SessionRecord =>
  ({
    id: "session-1",
    hostId: "host-a",
    status: "running",
    title: "Pick a favorite color",
    updatedAt: "2026-09-10T10:00:00.000Z",
    runtimeAdapter: "claude-code",
    transport: "claude-pty",
    runtimeAttachment: { state: "attached", backend: "rmux-control", recoverable: true },
    ...overrides,
  }) as SessionRecord;

function storeWithSession(session: SessionRecord) {
  const store = new FleetStore();
  store.applyDelta({ kind: "session_status", session });
  return store;
}

function selected(store: FleetStore) {
  const found = store.snapshot.sessions.find((session) => session.id === "session-1");
  if (!found) throw new Error("session missing from the snapshot");
  return found;
}

test("an undecorated status delta keeps the transport and attachment it omits", () => {
  const store = storeWithSession(attached());

  store.applyDelta({
    kind: "session_status",
    session: attached({
      status: "needs_attention",
      updatedAt: "2026-09-10T10:00:01.000Z",
      transport: undefined,
      runtimeAttachment: undefined,
    }),
  });

  const session = selected(store);
  expect(session.status).toBe("needs_attention");
  expect(session.transport).toBe("claude-pty");
  expect(session.runtimeAttachment).toEqual({
    state: "attached",
    backend: "rmux-control",
    recoverable: true,
  });
});

test("a decorated status delta still applies a real detach", () => {
  const store = storeWithSession(attached());

  store.applyDelta({
    kind: "session_status",
    session: attached({
      status: "stopped",
      updatedAt: "2026-09-10T10:00:02.000Z",
      runtimeAttachment: { state: "detached", backend: "rmux-control", recoverable: true },
    }),
  });

  expect(selected(store).runtimeAttachment).toEqual({
    state: "detached",
    backend: "rmux-control",
    recoverable: true,
  });
});

test("a session first seen through an undecorated delta is stored as-is", () => {
  const store = storeWithSession(attached({ transport: undefined, runtimeAttachment: undefined }));

  const session = selected(store);
  expect(session.transport).toBeUndefined();
  expect(session.runtimeAttachment).toBeUndefined();
});

test("a fresh owner projection replaces profile metadata at the same session timestamp", () => {
  const old = attached({ providerProfile: { id: "old", label: "Old Claude", enabled: true } });
  const store = storeWithSession(old);
  store.applyDelta({
    kind: "session_status",
    session: { ...old, providerProfile: { id: "new", label: "New Claude", enabled: true } },
  });
  expect(selected(store).providerProfile?.id).toBe("new");
  store.applyDelta({
    kind: "session_status",
    session: { ...old, updatedAt: "2026-01-01T00:00:00.000Z" },
  });
  expect(selected(store).providerProfile?.id).toBe("new");
});
