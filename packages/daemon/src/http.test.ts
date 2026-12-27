import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { expect, test } from "bun:test";
import { z } from "zod";
import { SESSION_ROUTES } from "@agent-canvas/shared/api-routes";
import {
  isSseDelta,
  readBody,
  readRouteJson,
  readValidatedJson,
  REQUEST_BODY_LIMIT_BYTES,
} from "./http";

const looseGreeting = z.looseObject({ name: z.string() });

test("request bodies are capped before reading a declared oversized payload", async () => {
  const request = {
    headers: { "content-length": String(REQUEST_BODY_LIMIT_BYTES + 1) },
  } as unknown as IncomingMessage;
  await expect(readBody(request)).rejects.toThrow("Request body exceeds");
});

test("request body caching preserves a payload read by signature verification", async () => {
  const request = Object.assign(Readable.from(["portable backup"]), {
    headers: { "content-length": String(Buffer.byteLength("portable backup")) },
  }) as unknown as IncomingMessage;
  expect(await readBody(request)).toBe("portable backup");
  expect(await readBody(request)).toBe("portable backup");
});

test("durable launch and cleanup operation deltas can cross the fleet SSE bridge", () => {
  expect(isSseDelta({ kind: "session_launch" })).toBe(true);
  expect(isSseDelta({ kind: "workspace_cleanup" })).toBe(true);
});

// Issue #9 section 0: isSseDelta's hardcoded kind array was missing two
// SseDelta union members. Both must be recognized now that the check is
// derived from the union itself instead of a hand-maintained list.
test("session_relocation and pull_request deltas are recognized (the drift bug this unit fixes)", () => {
  expect(isSseDelta({ kind: "session_relocation" })).toBe(true);
  expect(isSseDelta({ kind: "pull_request" })).toBe(true);
});

test("isSseDelta still rejects a kind outside the SseDelta union", () => {
  expect(isSseDelta({ kind: "not_a_real_kind" })).toBe(false);
  expect(isSseDelta({})).toBe(false);
  expect(isSseDelta(null)).toBe(false);
});

test("readRouteJson derives the body type from the route and behaves exactly like readJson", async () => {
  const body = JSON.stringify({ title: "Renamed" });
  const request = Object.assign(Readable.from([body]), {
    headers: { "content-length": String(Buffer.byteLength(body)) },
  }) as unknown as IncomingMessage;
  const parsed = await readRouteJson(SESSION_ROUTES.renameSession, request);
  expect(parsed).toEqual({ title: "Renamed" });
});

test("readValidatedJson passes a well-shaped body through the schema", async () => {
  const parsed = await readValidatedJson(jsonRequest({ name: "peer-daemon" }), looseGreeting);
  expect(parsed).toEqual({ name: "peer-daemon" });
});

test("readValidatedJson tolerates unknown keys from a newer paired daemon (loose policy)", async () => {
  const parsed = await readValidatedJson(
    jsonRequest({ name: "peer-daemon", futureField: "added by a newer daemon" }),
    looseGreeting,
  );
  expect(parsed).toEqual({ name: "peer-daemon", futureField: "added by a newer daemon" });
});

test("readValidatedJson rejects a body that fails the schema with a 400", async () => {
  await expect(readValidatedJson(jsonRequest({ name: 42 }), looseGreeting)).rejects.toMatchObject({
    status: 400,
  });
});

test("readValidatedJson rejects invalid JSON with a 400 instead of throwing SyntaxError", async () => {
  const request = Object.assign(Readable.from(["not json"]), {
    headers: { "content-length": String(Buffer.byteLength("not json")) },
  }) as unknown as IncomingMessage;
  await expect(readValidatedJson(request, looseGreeting)).rejects.toMatchObject({ status: 400 });
});

function jsonRequest(body: unknown): IncomingMessage {
  const encoded = JSON.stringify(body);
  return Object.assign(Readable.from([encoded]), {
    headers: { "content-length": String(Buffer.byteLength(encoded)) },
  }) as unknown as IncomingMessage;
}
