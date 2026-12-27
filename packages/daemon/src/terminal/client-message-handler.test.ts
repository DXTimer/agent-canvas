import { describe, expect, test } from "bun:test";
import type { LiveTerminalBackend } from "./backends";
import { handleTerminalClientMessage } from "./client-message-handler";

function fixture() {
  const writes: string[] = [];
  const statuses: string[] = [];
  const resolved: string[] = [];
  const terminal: LiveTerminalBackend = {
    source: "test",
    write: (data) => writes.push(Buffer.isBuffer(data) ? data.toString("utf8") : data),
    resize: () => undefined,
    kill: () => undefined,
    onData: () => undefined,
    onExit: () => undefined,
  };
  const handle = (data: string) =>
    handleTerminalClientMessage({
      sessionId: "session-1",
      data: Buffer.from(data),
      isBinary: true,
      liveTerminal: terminal,
    });
  return { handle, resolved, statuses, writes };
}

describe("handleTerminalClientMessage", () => {
  test("forwards mouse and typing frames without producing status updates", () => {
    const { handle, resolved, statuses, writes } = fixture();
    const wheelUp = "\x1b[<64;120;24M";

    handle(wheelUp);
    handle("draft text");

    expect(writes).toEqual([wheelUp, "draft text"]);
    expect(statuses).toEqual([]);
    expect(resolved).toEqual([]);
  });

  test("forwards submit and interruption input while waiting for provider lifecycle facts", () => {
    const { handle, resolved, statuses, writes } = fixture();

    handle("\r");
    handle("\x03");
    handle("\x1b");

    expect(writes).toEqual(["\r", "\x03", "\x1b"]);
    expect(statuses).toEqual([]);
    expect(resolved).toEqual([]);
  });

  test("does not treat multiline bracketed paste as prompt submission", () => {
    const { handle, resolved, statuses, writes } = fixture();
    const paste = "\x1b[200~first paragraph\r\rsecond paragraph\x1b[201~";

    handle(paste);

    expect(writes).toEqual([paste]);
    expect(statuses).toEqual([]);
    expect(resolved).toEqual([]);
  });
});

describe("handleTerminalClientMessage — viewer device reports", () => {
  test("a viewer's device-attributes reply never reaches the PTY", () => {
    // The bug this guards: an interactive prompt makes the CLI send `ESC[c`.
    // rmux answers it, but the query is also broadcast to every viewer, and
    // every xterm answers it too — unprompted. Writing that through delivered
    // an ESC-prefixed sequence to the CLI as keystrokes at the exact moment its
    // selection prompt opened, which reads as cancel. Prose never queries,
    // which is why only prompts broke.
    const { handle, writes, statuses, resolved } = fixture();

    handle("\x1b[?1;2c");

    expect(writes).toEqual([]);
    expect(statuses).toEqual([]);
    expect(resolved).toEqual([]);
  });

  test("the prompt is still fully drivable while reports are dropped", () => {
    const { handle, writes } = fixture();

    // A viewer answering a query, interleaved with a user actually choosing.
    handle("\x1b[?1;2c");
    handle("\x1b[B"); // arrow down
    handle("\x1b[?1;2c");
    handle("2");
    handle("\r");

    expect(writes).toEqual(["\x1b[B", "2", "\r"]);
  });

  test("escape still reaches the PTY so the user can cancel a prompt themselves", () => {
    const { handle, writes, resolved } = fixture();

    handle("\x1b");

    expect(writes).toEqual(["\x1b"]);
    expect(resolved).toEqual([]);
  });
});
