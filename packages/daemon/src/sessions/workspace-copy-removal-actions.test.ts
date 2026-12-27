import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { HostRecord, SessionRecord } from "@agent-canvas/shared";
import { createSessionWorkspaceCopyRemovalActions } from "./workspace-copy-removal-actions";
import { handleSessionHttpRoute } from "./http-routes";

const session = (ownerHostId: string): SessionRecord => ({
  id: "session-1",
  hostId: ownerHostId,
  placement: { ownerHostId, epoch: 3 },
  contextId: "current-context",
  runtimeAdapter: "claude-code",
  status: "stopped",
  title: "Relocated",
  prompt: "continue",
  createdAt: "2026-08-21T00:00:00.000Z",
  updatedAt: "2026-08-21T00:00:00.000Z",
  contextSnapshot: {
    contextId: "current-context",
    label: "current",
    path: "/current",
    type: "controlled_workspace",
    workspaceCopies: [
      {
        contextId: "source-context",
        hostId: "source-host",
        path: "/source",
        type: "repo_worktree",
        managedBy: "agent-canvas",
        ownerSessionId: "session-1",
      },
    ],
  },
});

test("workspace-copy removal projects into the local authoritative session", async () => {
  const marked: string[] = [];
  const actions = createSessionWorkspaceCopyRemovalActions({
    localHostId: "target-host",
    getSession: () => session("target-host"),
    remoteHostForSession: async () => null,
    fetchSignedJson: async () => {
      throw new Error("unexpected remote projection");
    },
    markLocalCopyRemoved: (sessionId, contextId, removedAt) =>
      void marked.push(`${sessionId}:${contextId}:${removedAt}`),
  });

  const receipt = await actions.project("session-1", "source-context", "2026-08-22T00:00:00.000Z");
  expect(receipt.ownerHostId).toBe("target-host");
  expect(marked).toEqual(["session-1:source-context:2026-08-22T00:00:00.000Z"]);
});

test("source coordinator routes the tombstone to the current placement owner with signing", async () => {
  const target = {
    id: "target-host",
    address: "http://target.example:4127",
  } as HostRecord;
  let request: { host?: HostRecord; url?: string; init?: RequestInit } = {};
  const actions = createSessionWorkspaceCopyRemovalActions({
    localHostId: "source-host",
    getSession: () => undefined,
    remoteHostForSession: async () => target,
    fetchSignedJson: async <T>(
      host: HostRecord,
      url: string,
      _timeout?: number,
      init?: RequestInit,
    ) => {
      request = { host, url, init };
      return {
        sessionId: "session-1",
        contextId: "source-context",
        ownerHostId: target.id,
        removedAt: "2026-08-22T00:00:00.000Z",
      } as T;
    },
    markLocalCopyRemoved: () => {
      throw new Error("stale source must not be updated as authoritative");
    },
  });

  const receipt = await actions.project("session-1", "source-context", "2026-08-22T00:00:00.000Z");
  expect(receipt.ownerHostId).toBe("target-host");
  expect(request.host).toBe(target);
  expect(request.url).toContain("/sessions/session-1/workspace-copies/source-context/removed");
  expect(JSON.parse(String(request.init?.body))).toEqual({
    removedAt: "2026-08-22T00:00:00.000Z",
  });
});

test("stale local session row follows its declared placement owner", async () => {
  const currentOwner = {
    id: "current-owner",
    address: "http://current-owner.example:4127",
  } as HostRecord;
  let signedHost: HostRecord | undefined;
  const actions = createSessionWorkspaceCopyRemovalActions({
    localHostId: "former-owner",
    getSession: () => session("current-owner"),
    remoteHostForSession: async () => currentOwner,
    fetchSignedJson: async <T>(host: HostRecord) => {
      signedHost = host;
      return {
        sessionId: "session-1",
        contextId: "source-context",
        ownerHostId: currentOwner.id,
        removedAt: "2026-08-22T00:00:00.000Z",
      } as T;
    },
    markLocalCopyRemoved: () => {
      throw new Error("stale local session row must not be updated");
    },
  });

  const receipt = await actions.project("session-1", "source-context", "2026-08-22T00:00:00.000Z");
  expect(receipt.ownerHostId).toBe("current-owner");
  expect(signedHost).toBe(currentOwner);
});

test("workspace-copy removal receipt is exposed through the session mutation route", async () => {
  let received: string[] = [];
  const request = {
    method: "POST",
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify({ removedAt: "2026-08-22T00:00:00.000Z" }));
    },
  } as unknown as IncomingMessage;
  const responseState = { status: 0, body: "" };
  const response = {
    writeHead(status: number) {
      responseState.status = status;
      return response;
    },
    end(body: string) {
      responseState.body = body;
    },
  } as unknown as ServerResponse;
  const actions = {
    projectSessionWorkspaceCopyRemoval: async (
      sessionId: string,
      contextId: string,
      removedAt: string,
    ) => {
      received = [sessionId, contextId, removedAt];
      return { sessionId, contextId, ownerHostId: "target-host", removedAt };
    },
  } as unknown as Parameters<typeof handleSessionHttpRoute>[0]["actions"];

  expect(
    await handleSessionHttpRoute({
      request,
      response,
      url: new URL(
        "http://local/api/sessions/session%2Fone/workspace-copies/context%2Fsource/removed",
      ),
      actions,
    }),
  ).toBe(true);
  expect(received).toEqual(["session/one", "context/source", "2026-08-22T00:00:00.000Z"]);
  expect(responseState.status).toBe(200);
});
