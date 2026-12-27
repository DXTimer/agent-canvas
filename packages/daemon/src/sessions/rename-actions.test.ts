import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, test } from "bun:test";
import type { HostRecord, SessionRecord, SseDelta } from "@agent-canvas/shared";
import { handleSessionHttpRoute } from "./http-routes";
import { createSessionRenameActions } from "./rename-actions";

const session = (): SessionRecord => ({
  id: "session-1",
  hostId: "local",
  contextId: "context-1",
  runtimeAdapter: "codex-cli",
  status: "running",
  title: "Old name",
  prompt: "Do the work",
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
});

describe("session rename actions", () => {
  test("persists, synchronizes the provider, and broadcasts the renamed session", async () => {
    let record = session();
    const providerNames: string[] = [];
    const deltas: SseDelta[] = [];
    const actions = createSessionRenameActions({
      getSession: (id) => (id === record.id ? record : undefined),
      remoteHostForSession: async () => null,
      fetchSignedJson: async () => {
        throw new Error("unexpected remote request");
      },
      assertLocalWritable: () => undefined,
      assertHostWritable: () => undefined,
      updateSessionTitle: (_id, title) => {
        record = { ...record, title, updatedAt: "2026-08-01T00:01:00.000Z" };
      },
      renameRuntimeSession: async (_session, title) => {
        providerNames.push(title);
      },
      emitDelta: (delta) => deltas.push(delta),
    });

    const response = await actions.renameSession(record.id, { title: "  Better   session name  " });

    expect(response.session.title).toBe("Better session name");
    expect(providerNames).toEqual(["Better session name"]);
    expect(deltas).toEqual([{ kind: "session_status", session: record }]);
  });

  test("forwards a fleet rename to the owning host", async () => {
    const remote = {
      id: "remote",
      address: "http://remote.test",
    } as HostRecord;
    let requestedUrl = "";
    let requestedInit: RequestInit | undefined;
    const actions = createSessionRenameActions({
      getSession: () => undefined,
      remoteHostForSession: async () => remote,
      fetchSignedJson: async <T>(
        _host: HostRecord,
        url: string,
        _timeout?: number,
        init?: RequestInit,
      ) => {
        requestedUrl = url;
        requestedInit = init;
        return { session: session() } as T;
      },
      assertLocalWritable: () => undefined,
      assertHostWritable: () => undefined,
      updateSessionTitle: () => undefined,
      renameRuntimeSession: async () => undefined,
      emitDelta: () => undefined,
    });

    await actions.renameSession("session/remote", { title: "Remote name" });

    expect(requestedUrl).toBe("http://remote.test/api/sessions/session%2Fremote");
    expect(requestedInit?.method).toBe("PATCH");
    expect(requestedInit?.body).toBe(JSON.stringify({ title: "Remote name" }));
  });

  test("explains when the owning host predates session rename support", async () => {
    const remote = {
      id: "remote",
      name: "Build machine",
      address: "http://remote.test",
    } as HostRecord;
    const actions = createSessionRenameActions({
      getSession: () => undefined,
      remoteHostForSession: async () => remote,
      fetchSignedJson: async () => {
        throw new Error("404 Not Found");
      },
      assertLocalWritable: () => undefined,
      assertHostWritable: () => undefined,
      updateSessionTitle: () => undefined,
      renameRuntimeSession: async () => undefined,
      emitDelta: () => undefined,
    });

    await expect(actions.renameSession("remote-session", { title: "Remote name" })).rejects.toThrow(
      "Session rename is not supported by Build machine yet. Update Agent Canvas on that host and try again.",
    );
  });

  test("rejects empty and overlong names", async () => {
    const record = session();
    const actions = createSessionRenameActions({
      getSession: () => record,
      remoteHostForSession: async () => null,
      fetchSignedJson: async <T>() => ({ session: record }) as T,
      assertLocalWritable: () => undefined,
      assertHostWritable: () => undefined,
      updateSessionTitle: () => undefined,
      renameRuntimeSession: async () => undefined,
      emitDelta: () => undefined,
    });

    await expect(actions.renameSession(record.id, { title: "   " })).rejects.toThrow(
      "Session title is required",
    );
    await expect(actions.renameSession(record.id, { title: "x".repeat(81) })).rejects.toThrow(
      "80 characters or fewer",
    );
  });

  test("PATCH /api/sessions/:id exposes the rename contract", async () => {
    let received: { id: string; title: string } | undefined;
    const responseState = { status: 0, body: "" };
    const request = {
      method: "PATCH",
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify({ title: "API name" }));
      },
    } as unknown as IncomingMessage;
    const response = {
      writeHead(status: number) {
        responseState.status = status;
        return response;
      },
      end(body: string) {
        responseState.body = body;
      },
    } as unknown as ServerResponse;
    const record = session();
    const actions = {
      renameSession: async (id: string, body: { title: string }) => {
        received = { id, title: body.title };
        return { session: { ...record, id, title: body.title } };
      },
    } as unknown as Parameters<typeof handleSessionHttpRoute>[0]["actions"];

    const handled = await handleSessionHttpRoute({
      request,
      response,
      url: new URL("http://local/api/sessions/session%2Fone"),
      actions,
    });

    expect(handled).toBe(true);
    expect(received).toEqual({ id: "session/one", title: "API name" });
    expect(responseState.status).toBe(200);
    expect(JSON.parse(responseState.body).session.title).toBe("API name");
  });
});
