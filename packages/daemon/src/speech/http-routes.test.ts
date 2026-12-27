import { Readable } from "node:stream";
import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { SpeechRenditionRecord } from "@agent-canvas/shared";

import { handleSpeechHttpRoute, type SpeechHttpRouteActions } from "./http-routes";

function rendition(overrides: Partial<SpeechRenditionRecord> = {}): SpeechRenditionRecord {
  return {
    id: "rendition-1",
    sourceHash: "hash-1",
    sessionId: "session-1",
    sourceText: "The fix landed in store.ts:412.",
    spokenText: "The fix landed in the session store.",
    promptVersion: "v1",
    model: null,
    variant: "timeline+tools",
    lookups: [],
    createdAt: "2026-09-05T00:00:00.000Z",
    rating: null,
    ratedAt: null,
    ...overrides,
  };
}

function fakeActions(overrides: Partial<SpeechHttpRouteActions> = {}) {
  const calls: unknown[] = [];
  const actions: SpeechHttpRouteActions = {
    createRendition: async (request) => {
      calls.push(["createRendition", request]);
      return { rendition: rendition(), cached: false };
    },
    rateRendition: async (renditionId, request) => {
      calls.push(["rateRendition", renditionId, request]);
      return {
        rendition: rendition({ rating: request.rating, ratedAt: "2026-09-05T01:00:00.000Z" }),
      };
    },
    listRenditions: (query) => {
      calls.push(["listRenditions", query]);
      return { renditions: [rendition()] };
    },
    ...overrides,
  };
  return { calls, actions };
}

function request(method: string, body?: unknown) {
  const encoded = body === undefined ? "" : JSON.stringify(body);
  const stream = Readable.from(encoded ? [encoded] : []);
  return Object.assign(stream, {
    method,
    headers: encoded ? { "content-length": String(Buffer.byteLength(encoded)) } : {},
    socket: { remoteAddress: "127.0.0.1" },
  }) as IncomingMessage;
}

function fakeResponse() {
  const state = { status: 0, body: "", value: undefined as unknown as ServerResponse };
  state.value = {
    writeHead(status: number) {
      state.status = status;
      return this;
    },
    end(body?: string) {
      state.body = body ?? "";
      return this;
    },
  } as unknown as ServerResponse;
  return state;
}

const url = (path: string) => new URL(`http://127.0.0.1${path}`);

test("a fresh rendition answers 201; a cached one answers 200", async () => {
  for (const cached of [false, true]) {
    const { actions } = fakeActions({
      createRendition: async () => ({ rendition: rendition(), cached }),
    });
    const response = fakeResponse();

    const matched = await handleSpeechHttpRoute({
      request: request("POST", { sessionId: "session-1", text: "The fix landed." }),
      response: response.value,
      url: url("/api/speech/renditions"),
      actions,
    });

    expect(matched).toBe(true);
    expect(response.status).toBe(cached ? 200 : 201);
  }
});

test("a rating reaches the action and comes back on the row", async () => {
  const { actions, calls } = fakeActions();
  const response = fakeResponse();

  await handleSpeechHttpRoute({
    request: request("POST", { rating: "bad" }),
    response: response.value,
    url: url("/api/speech/renditions/rendition-1/rating"),
    actions,
  });

  expect(calls).toEqual([["rateRendition", "rendition-1", { rating: "bad" }]]);
  expect(JSON.parse(response.body).rendition.rating).toBe("bad");
});

test("clearing a rating is a rating of null, not an omitted field", async () => {
  const { actions, calls } = fakeActions();

  await handleSpeechHttpRoute({
    request: request("POST", { rating: null }),
    response: fakeResponse().value,
    url: url("/api/speech/renditions/rendition-1/rating"),
    actions,
  });

  expect(calls).toEqual([["rateRendition", "rendition-1", { rating: null }]]);
});

// The improvement loop is this read, and nothing else, until there is enough
// rated data to justify a screen.
test("the list passes its filter through, coercing the numeric bound", async () => {
  const { actions, calls } = fakeActions();

  await handleSpeechHttpRoute({
    request: request("GET"),
    response: fakeResponse().value,
    url: url("/api/speech/renditions?rating=bad&limit=25"),
    actions,
  });

  expect(calls).toEqual([["listRenditions", { rating: "bad", limit: 25 }]]);
});

test("a nonsense filter is refused rather than silently listing everything", async () => {
  const { actions } = fakeActions();

  await expect(
    handleSpeechHttpRoute({
      request: request("GET"),
      response: fakeResponse().value,
      url: url("/api/speech/renditions?rating=lovely"),
      actions,
    }),
  ).rejects.toMatchObject({ status: 400 });
});

test("a body with no text at all is refused at the boundary", async () => {
  const { actions, calls } = fakeActions();

  await expect(
    handleSpeechHttpRoute({
      request: request("POST", { sessionId: "session-1", text: "" }),
      response: fakeResponse().value,
      url: url("/api/speech/renditions"),
      actions,
    }),
  ).rejects.toBeDefined();
  expect(calls).toEqual([]);
});

test("an unrelated path is left for the next handler", async () => {
  const { actions } = fakeActions();

  const matched = await handleSpeechHttpRoute({
    request: request("GET"),
    response: fakeResponse().value,
    url: url("/api/sessions"),
    actions,
  });

  expect(matched).toBe(false);
});
