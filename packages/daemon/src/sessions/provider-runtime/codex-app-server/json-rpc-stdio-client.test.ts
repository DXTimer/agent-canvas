import { spyOn, describe, expect, test } from "bun:test";
import {
  JsonRpcError,
  JsonRpcStdioClient,
  JSON_RPC_CONNECTION_CLOSED,
  type JsonRpcStdioClientDeps,
} from "./json-rpc-stdio-client";

/**
 * A fully synchronous, in-memory harness: the client only needs `stdin.write`
 * and `stdout.on("data")`, so no real child process or stream is required. Data
 * "from the server" is delivered by calling `feed(...)`; bytes the client writes
 * land in `sent` (each a framed, newline-terminated JSON line).
 */
function makeHarness() {
  const sent: string[] = [];
  const malformed: string[] = [];
  const exitHandlers: Array<() => void> = [];
  let dataCb: (chunk: Buffer | string) => void = () => undefined;

  const deps = {
    stdin: {
      write(chunk: string, callback?: (error?: Error) => void) {
        sent.push(chunk);
        callback?.();
        return true;
      },
    },
    stdout: {
      on(event: string, cb: (chunk: Buffer | string) => void) {
        if (event === "data") dataCb = cb;
      },
    },
    onExit: (handler: () => void) => exitHandlers.push(handler),
    onMalformedLine: (line: string) => malformed.push(line),
  } as unknown as JsonRpcStdioClientDeps;

  const client = new JsonRpcStdioClient(deps);
  return {
    client,
    sent,
    malformed,
    feed: (raw: Buffer | string) => dataCb(raw),
    closeProcess: () => exitHandlers.forEach((h) => h()),
    lastSent: () => JSON.parse(sent[sent.length - 1]!.trim()),
  };
}

describe("JsonRpcStdioClient framing + correlation", () => {
  test("frames a request as one newline-terminated JSON line", () => {
    const h = makeHarness();
    void h.client.request("initialize", { clientInfo: { name: "x" } });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.endsWith("\n")).toBe(true);
    expect(h.lastSent()).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "x" } },
    });
  });

  test("resolves a request with its result, correlated by id", async () => {
    const h = makeHarness();
    const p = h.client.request("thread/start", { cwd: "/tmp" });
    h.feed(`{"id":1,"result":{"thread":{"id":"t-1"}}}\n`);
    await expect(p).resolves.toEqual({ thread: { id: "t-1" } });
  });

  test("increments ids so concurrent requests resolve independently", async () => {
    const h = makeHarness();
    const p1 = h.client.request("a");
    const p2 = h.client.request("b");
    // Answer out of order.
    h.feed(`{"id":2,"result":"second"}\n{"id":1,"result":"first"}\n`);
    await expect(p1).resolves.toBe("first");
    await expect(p2).resolves.toBe("second");
  });

  test("maps an error response to a rejected JsonRpcError", async () => {
    const h = makeHarness();
    const p = h.client.request("turn/start", {});
    h.feed(`{"id":1,"error":{"code":-32000,"message":"boom","data":{"x":1}}}\n`);
    await expect(p).rejects.toBeInstanceOf(JsonRpcError);
    await p.catch((err: JsonRpcError) => {
      expect(err.code).toBe(-32000);
      expect(err.message).toBe("boom");
      expect(err.data).toEqual({ x: 1 });
    });
  });

  test("reassembles messages split across chunks and coalesced in one chunk", async () => {
    const h = makeHarness();
    const notifications: Array<[string, unknown]> = [];
    h.client.onNotification((method, params) => notifications.push([method, params]));

    const p = h.client.request("initialize");
    // Split the response across two feeds.
    h.feed(`{"id":1,"resu`);
    h.feed(`lt":{"ok":true}}\n`);
    await expect(p).resolves.toEqual({ ok: true });

    // Two notifications delivered in a single chunk.
    h.feed(
      `{"method":"turn/started","params":{"a":1}}\n{"method":"turn/completed","params":{"b":2}}\n`,
    );
    expect(notifications).toEqual([
      ["turn/started", { a: 1 }],
      ["turn/completed", { b: 2 }],
    ]);
  });

  test("dispatches notifications (method, no id) to the notification handler", () => {
    const h = makeHarness();
    const seen: Array<[string, unknown]> = [];
    h.client.onNotification((method, params) => seen.push([method, params]));
    h.feed(`{"method":"thread/started","params":{"thread":{"id":"t"}}}\n`);
    expect(seen).toEqual([["thread/started", { thread: { id: "t" } }]]);
  });

  test("preserves multibyte text when every UTF-8 byte arrives separately", async () => {
    const h = makeHarness();
    const text = "Chào bạn — Καλημέρα — 你好 — مرحبًا — 🧪🚀";
    const notifications: unknown[] = [];
    const requests: unknown[] = [];
    h.client.onNotification((method, params) => notifications.push({ method, params }));
    h.client.onServerRequest((method, id, params) => requests.push({ method, id, params }));
    const pending = h.client.request("thread/read");
    const frames = [
      { method: "item/agentMessage/delta", params: { delta: text } },
      { id: 42, method: "item/tool/requestUserInput", params: { question: text } },
      { id: 1, result: { text } },
    ];
    const bytes = Buffer.from(frames.map((frame) => JSON.stringify(frame) + "\n").join(""));
    for (let index = 0; index < bytes.length; index++) h.feed(bytes.subarray(index, index + 1));
    expect(notifications).toEqual([frames[0]]);
    expect(requests).toEqual([frames[1]]);
    await expect(pending).resolves.toEqual({ text });
    expect(h.malformed).toEqual([]);
    h.client.dispose();
  });

  test("routes server-initiated requests (id + method) and answers them", async () => {
    const h = makeHarness();
    const requests: Array<[string, unknown, unknown]> = [];
    h.client.onServerRequest((method, id, params) => requests.push([method, id, params]));
    h.feed(`{"id":7,"method":"execCommandApproval","params":{"command":["ls"]}}\n`);
    expect(requests).toEqual([["execCommandApproval", 7, { command: ["ls"] }]]);

    await h.client.respond(7, { decision: "approved" });
    expect(h.lastSent()).toEqual({ jsonrpc: "2.0", id: 7, result: { decision: "approved" } });

    h.client.respondError(8, { code: -32601, message: "nope" });
    expect(h.lastSent()).toEqual({
      jsonrpc: "2.0",
      id: 8,
      error: { code: -32601, message: "nope" },
    });
  });

  test("notify() writes a notification with no id", () => {
    const h = makeHarness();
    h.client.notify("initialized");
    expect(h.lastSent()).toEqual({ jsonrpc: "2.0", method: "initialized" });
  });

  test("a response on a closed connection rejects without writing or claiming acceptance", async () => {
    const h = makeHarness();
    h.closeProcess();
    await expect(h.client.respond(7, { decision: "approved" })).rejects.toThrow(
      "connection is closed",
    );
    expect(h.sent).toEqual([]);
  });

  test("rejects in-flight requests when the connection closes", async () => {
    const h = makeHarness();
    const p = h.client.request("turn/start");
    h.closeProcess();
    await expect(p).rejects.toBeInstanceOf(JsonRpcError);
    await p.catch((err: JsonRpcError) => expect(err.code).toBe(JSON_RPC_CONNECTION_CLOSED));
    // A request after close rejects immediately rather than hanging.
    await expect(h.client.request("thread/read")).rejects.toBeInstanceOf(JsonRpcError);
  });

  test("routes malformed lines to onMalformedLine without throwing", () => {
    const h = makeHarness();
    h.feed(`not json at all\n`);
    expect(h.malformed).toEqual(["not json at all"]);
  });

  test("honors a per-request timeout", async () => {
    const h = makeHarness();
    const p = h.client.request("slow", undefined, { timeoutMs: 5 });
    await expect(p).rejects.toBeInstanceOf(JsonRpcError);
  });
});

test("aborting a native completion race discards only that pending RPC", async () => {
  const h = makeHarness();
  const controller = new AbortController();
  const pending = h.client.request(
    "session/prompt",
    {},
    { signal: controller.signal, timeoutMs: 60_000 },
  );
  const oldId = h.lastSent().id;
  controller.abort();
  await expect(pending).rejects.toThrow("cancelled");
  const next = h.client.request("session/prompt", {});
  const nextId = h.lastSent().id;
  h.feed(`${JSON.stringify({ id: oldId, result: { stopReason: "old" } })}\n`);
  h.feed(`${JSON.stringify({ id: nextId, result: { stopReason: "new" } })}\n`);
  expect(await next).toEqual({ stopReason: "new" });
  h.client.dispose();
});

test("diagnostics bound payload-free samples and reconcile timed-out native RPCs", async () => {
  const h = makeHarness();
  h.feed("private-secret-malformed\nnull\n{}\n");
  h.client.recordUnknownEvent("future/native/event");
  const pending = h.client.request(
    "turn/start",
    { secret: "never-diagnose-this" },
    { timeoutMs: 5 },
  );
  expect(h.client.diagnostics().pending).toEqual([
    { method: "turn/start", ageMs: expect.any(Number) },
  ]);
  await expect(pending).rejects.toThrow("timed out");
  const diagnostics = h.client.diagnostics();
  expect(diagnostics).toMatchObject({
    decodeFailures: 1,
    malformedFrames: 2,
    unknownEvents: 1,
    timeouts: 1,
    pendingCount: 0,
  });
  expect(diagnostics.uncertain).toHaveLength(1);
  expect(JSON.stringify(diagnostics)).not.toContain("private-secret");
  expect(JSON.stringify(diagnostics)).not.toContain("never-diagnose-this");
  h.feed('{"id":1,"result":{}}\n');
  expect(h.client.diagnostics().uncertain).toHaveLength(0);
  h.client.dispose();
});

test("timed-out replies can provide exact late admission once, without replay or normal resolution", async () => {
  const h = makeHarness();
  const late: unknown[] = [];
  const pending = h.client.request(
    "turn/start",
    {},
    { timeoutMs: 5, onLateResult: (value) => late.push(value) },
  );
  await expect(pending).rejects.toThrow("timed out");
  expect(h.client.diagnostics().uncertain).toHaveLength(1);
  h.feed('{"id":1,"result":{"turn":{"id":"native-turn"}}}\n');
  h.feed('{"id":1,"result":{"turn":{"id":"native-turn"}}}\n');
  expect(late).toEqual([{ turn: { id: "native-turn" } }]);
  expect(h.sent).toHaveLength(1);
  expect(h.client.diagnostics().uncertain).toHaveLength(0);
});
test("closed bindings and late errors never admit a timed-out turn", async () => {
  const h = makeHarness();
  const late: unknown[] = [];
  const first = h.client.request(
    "turn/start",
    {},
    { timeoutMs: 5, onLateResult: (value) => late.push(value) },
  );
  await expect(first).rejects.toThrow("timed out");
  h.feed('{"id":1,"error":{"code":-1,"message":"declined"}}\n');
  const second = h.client.request(
    "turn/start",
    {},
    { timeoutMs: 5, onLateResult: (value) => late.push(value) },
  );
  await expect(second).rejects.toThrow("timed out");
  h.closeProcess();
  h.feed('{"id":2,"result":{"turn":{"id":"native-turn"}}}\n');
  expect(late).toEqual([]);
  expect(h.sent).toHaveLength(2);
});

test("expired late proof is ignored without replaying the uncertain request", async () => {
  const h = makeHarness();
  const late: unknown[] = [];
  await expect(
    h.client.request("turn/start", {}, { timeoutMs: 5, onLateResult: (value) => late.push(value) }),
  ).rejects.toThrow("timed out");
  const future = Date.now() + 5 * 60_000 + 1;
  const now = spyOn(Date, "now").mockReturnValue(future);
  try {
    h.feed('{"id":1,"result":{"turn":{"id":"expired-turn"}}}\n');
    expect(late).toEqual([]);
    expect(h.sent).toHaveLength(1);
  } finally {
    now.mockRestore();
    h.client.dispose();
  }
});

test("late-proof retention is bounded and evicted requests are never replayed", async () => {
  const h = makeHarness();
  const late: unknown[] = [];
  await Promise.all(
    Array.from({ length: 21 }, () =>
      h.client
        .request("turn/start", {}, { timeoutMs: 5, onLateResult: (value) => late.push(value) })
        .catch(() => undefined),
    ),
  );
  expect(h.client.diagnostics().uncertain).toHaveLength(20);
  h.feed('{"id":1,"result":{"turn":{"id":"evicted-turn"}}}\n');
  expect(late).toEqual([]);
  h.feed('{"id":21,"result":{"turn":{"id":"retained-turn"}}}\n');
  expect(late).toEqual([{ turn: { id: "retained-turn" } }]);
  expect(h.sent).toHaveLength(21);
  h.client.dispose();
});

test("disposed stdout ignores buffered notifications, responses and server requests", async () => {
  const h = makeHarness();
  const notifications: string[] = [];
  const requests: string[] = [];
  h.client.onNotification((method) => notifications.push(method));
  h.client.onServerRequest((method) => requests.push(method));
  const pending = h.client.request("turn/start", {});
  h.feed('{"method":"turn/started","params":');
  h.client.dispose();
  h.feed('{"threadId":"old","turn":{"id":"old-turn"}}}\n');
  h.feed(
    '{"id":1,"result":{"turn":{"id":"old-turn"}}}\n{"method":"turn/started","params":{}}\n{"id":99,"method":"item/tool/requestUserInput","params":{}}\nnot-json\n',
  );
  await expect(pending).rejects.toThrow("connection closed");
  expect(notifications).toEqual([]);
  expect(requests).toEqual([]);
  expect(h.malformed).toEqual([]);
  expect(h.client.diagnostics()).toMatchObject({
    closed: true,
    pendingCount: 0,
    decodeFailures: 0,
  });
});

test("disposal during a frame callback stops the remaining frames in the same chunk", async () => {
  const h = makeHarness();
  const notifications: string[] = [];
  const requests: string[] = [];
  h.client.onNotification((method) => {
    notifications.push(method);
    h.client.dispose();
  });
  h.client.onServerRequest((method) => requests.push(method));
  const pending = h.client.request("turn/start", {});
  h.feed(
    '{"method":"thread/closed","params":{}}\n{"method":"turn/started","params":{}}\n{"id":99,"method":"item/tool/requestUserInput","params":{}}\n{"id":1,"result":{"turn":{"id":"old-turn"}}}\n',
  );
  await expect(pending).rejects.toThrow("connection closed");
  expect(notifications).toEqual(["thread/closed"]);
  expect(requests).toEqual([]);
  expect(h.client.diagnostics()).toMatchObject({ closed: true, pendingCount: 0 });
});
