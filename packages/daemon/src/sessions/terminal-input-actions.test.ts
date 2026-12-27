import { describe, expect, test } from "bun:test";
import type { SessionRecord } from "@agent-canvas/shared";
import { createSessionTerminalInputActions } from "./terminal-input-actions";

const session: SessionRecord = {
  id: "session-1",
  hostId: "host-1",
  contextId: "context-1",
  runtimeAdapter: "claude-code",
  status: "needs_attention",
  title: "Terminal session",
  prompt: "run",
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
};

describe("terminal input session state", () => {
  test("submitting terminal bytes preserves state until authoritative provider evidence", () => {
    const writes: string[] = [];
    let inputAllowed = true;
    const actions = createSessionTerminalInputActions({
      getSession: (id) => (id === session.id ? session : undefined),
      remoteHostForSession: async () => null,
      fetchSignedJson: async () => {
        throw new Error("remote path should not run");
      },
      liveTerminalSessions: new Map([
        [
          session.id,
          {
            source: "test-terminal",
            write: (value: Buffer | string) => {
              writes.push(String(value));
            },
            resize: () => undefined,
            kill: () => undefined,
            onData: () => undefined,
            onExit: () => undefined,
          },
        ],
      ]),
      localHostRecord: () => ({
        id: "host-1",
        name: "local",
        address: "127.0.0.1",
        daemonVersion: "test",
        capabilities: [],
        lastSeen: "2026-08-01T00:00:00.000Z",
        status: "online",
      }),
      assertLocalWritable: () => undefined,
      assertHostWritable: () => undefined,
      assertTerminalAllowed: () => undefined,

      now: () => "2026-08-01T00:00:01.000Z",
      assertSessionInputAllowed: () => {
        if (!inputAllowed) throw new Error("relocation input fenced");
      },
    });

    actions.sendLocalTerminalInput(session.id, { input: "answer\r" });

    expect(writes).toEqual(["answer\r"]);
    expect(session.status).toBe("needs_attention");

    inputAllowed = false;
    expect(() => actions.sendLocalTerminalInput(session.id, { input: "late\r" })).toThrow(
      "relocation input fenced",
    );
    expect(writes).toEqual(["answer\r"]);
  });
});
