import { expect, test } from "bun:test";
import type { SessionRecord, SseDelta } from "@agent-canvas/shared";
import { createSessionDispositionActions } from "./disposition-actions";

const baseSession = (overrides: Partial<SessionRecord> = {}): SessionRecord => ({
  id: "session-1",
  hostId: "host-1",
  contextId: "context-1",
  runtimeAdapter: "codex-cli",
  status: "finished",
  disposition: "open",
  title: "Finished session",
  prompt: "Finish the task",
  createdAt: "2026-08-15T00:00:00.000Z",
  updatedAt: "2026-08-15T00:05:00.000Z",
  ...overrides,
});

test("setting a disposition persists intent, resolves attention, and emits the session", () => {
  let stored = baseSession();
  const resolved: string[] = [];
  const deltas: SseDelta[] = [];
  const actions = createSessionDispositionActions({
    getSession: (id) => (id === stored.id ? stored : undefined),
    remoteHostForSession: async () => null,
    fetchSignedJson: async () => {
      throw new Error("not used");
    },
    assertLocalWritable: () => undefined,
    assertHostWritable: () => undefined,
    updateDisposition: (_id, disposition) => {
      stored = { ...stored, disposition };
    },
    resolveSessionAttention: (id) => resolved.push(id),
    emitDelta: (delta) => deltas.push(delta),
  });

  const response = actions.setLocalSessionDisposition(stored.id, {
    disposition: "discarded",
  });

  expect(response.session.disposition).toBe("discarded");
  expect(resolved).toEqual([stored.id]);
  expect(deltas.at(-1)).toMatchObject({
    kind: "session_status",
    session: { id: stored.id, disposition: "discarded" },
  });
});

test("active sessions must be stopped before they can be marked done", () => {
  const stored = baseSession({ status: "running" });
  const actions = createSessionDispositionActions({
    getSession: () => stored,
    remoteHostForSession: async () => null,
    fetchSignedJson: async () => {
      throw new Error("not used");
    },
    assertLocalWritable: () => undefined,
    assertHostWritable: () => undefined,
    updateDisposition: () => undefined,
    resolveSessionAttention: () => undefined,
    emitDelta: () => undefined,
  });

  expect(() => actions.setLocalSessionDisposition(stored.id, { disposition: "done" })).toThrow(
    "Stop or finish the session before setting its disposition.",
  );
});
