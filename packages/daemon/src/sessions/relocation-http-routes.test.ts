import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { SessionRelocationOperation } from "@agent-canvas/shared";
import { handleSessionHttpRoute } from "./http-routes";

const operation: SessionRelocationOperation = {
  id: "relocation-1",
  idempotencyKey: "request-1",
  sessionId: "session-1",
  sourceHostId: "source-host",
  targetHostId: "target-host",
  basePlacementEpoch: 2,
  targetPlacementEpoch: 3,
  phase: "preflight",
  message: "Relocation staged for preflight.",
  attempt: 0,
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
};

test("session relocation routes start and inspect durable operations", async () => {
  const calls: unknown[] = [];
  const actions = {
    startSessionRelocation: (request: unknown) => {
      calls.push(request);
      return operation;
    },
    getSessionRelocation: (id: string) => {
      calls.push(id);
      return operation;
    },
  } as unknown as Parameters<typeof handleSessionHttpRoute>[0]["actions"];

  const started = fakeResponse();
  expect(
    await handleSessionHttpRoute({
      request: jsonRequest("POST", {
        idempotencyKey: "request-1",
        sessionId: "session-1",
        targetHostId: "target-host",
        targetWorkspacePath: "/srv/relocated/session-1",
        expectedPlacementEpoch: 2,
      }),
      response: started.value,
      url: new URL("http://127.0.0.1/api/session-relocations"),
      actions,
    }),
  ).toBe(true);
  expect(started.status).toBe(202);
  expect(JSON.parse(started.body)).toEqual({ operation });

  const inspected = fakeResponse();
  await handleSessionHttpRoute({
    request: jsonRequest("GET"),
    response: inspected.value,
    url: new URL("http://127.0.0.1/api/session-relocations/relocation-1"),
    actions,
  });
  expect(inspected.status).toBe(200);
  expect(JSON.parse(inspected.body)).toEqual({ operation });
  expect(calls).toEqual([
    {
      idempotencyKey: "request-1",
      sessionId: "session-1",
      targetHostId: "target-host",
      targetWorkspacePath: "/srv/relocated/session-1",
      expectedPlacementEpoch: 2,
    },
    "relocation-1",
  ]);
});

test("signed workspace relocation routes preflight, prepare, activate, and cleanup", async () => {
  const calls: unknown[] = [];
  const receipt = {
    workspaceTransferRef: `workspace-capsule-v1:${"a".repeat(64)}`,
    targetPath: "/approved/target",
    stagedPath: "/approved/.target.agent-canvas-relocation-relocation-1",
    activated: false,
  };
  const actions = {
    preflightSessionWorkspaceRelocation: async (
      id: string,
      request: { targetPath: string; repositoryIdentity: string },
      signedSourceHostId: string,
    ) => {
      calls.push(["preflight", id, signedSourceHostId, request]);
      return {
        ready: true as const,
        targetPath: request.targetPath,
        repositoryIdentity: request.repositoryIdentity,
      };
    },
    prepareSessionWorkspaceRelocation: async (
      id: string,
      request: unknown,
      signedSourceHostId: string,
    ) => {
      calls.push(["prepare", id, signedSourceHostId, request]);
      return receipt;
    },
    activateSessionWorkspaceRelocation: async (id: string, signedSourceHostId: string) => {
      calls.push(["activate", id, signedSourceHostId]);
      return { ...receipt, activated: true };
    },
    cleanupSessionWorkspaceRelocation: async (id: string, signedSourceHostId: string) => {
      calls.push(["cleanup", id, signedSourceHostId]);
    },
  } as unknown as Parameters<typeof handleSessionHttpRoute>[0]["actions"];
  const preflightBody = {
    sourceHostId: "source-host",
    targetHostId: "target-host",
    targetPath: "/approved/target",
    repositoryIdentity: "https://github.com/agent-canvas/relocation.git",
  };
  const prepareBody = {
    sourceHostId: "source-host",
    sourceBaseUrl: "http://source.internal:43110",
    targetHostId: "target-host",
    targetPath: "/approved/target",
    capsuleRef: receipt.workspaceTransferRef,
    manifestSha256: "a".repeat(64),
    manifestSizeBytes: 10,
    blobPlan: [{ sha256: "a".repeat(64), sizeBytes: 10 }],
    correlationId: "correlation-1",
  };

  const preflighted = fakeResponse();
  await handleSessionHttpRoute({
    request: jsonRequest("POST", preflightBody, "source-host"),
    response: preflighted.value,
    url: new URL("http://127.0.0.1/api/session-relocations/relocation-1/workspace/preflight"),
    actions,
  });
  expect(JSON.parse(preflighted.body)).toEqual({
    ready: true,
    targetPath: preflightBody.targetPath,
    repositoryIdentity: preflightBody.repositoryIdentity,
  });

  const prepared = fakeResponse();
  await handleSessionHttpRoute({
    request: jsonRequest("POST", prepareBody, "source-host"),
    response: prepared.value,
    url: new URL("http://127.0.0.1/api/session-relocations/relocation-1/workspace/prepare"),
    actions,
  });
  expect(prepared.status).toBe(201);
  expect(JSON.parse(prepared.body)).toEqual(receipt);

  const activated = fakeResponse();
  await handleSessionHttpRoute({
    request: jsonRequest("POST", undefined, "source-host"),
    response: activated.value,
    url: new URL("http://127.0.0.1/api/session-relocations/relocation-1/workspace/activate"),
    actions,
  });
  expect(JSON.parse(activated.body)).toEqual({ ...receipt, activated: true });

  const cleaned = fakeResponse();
  await handleSessionHttpRoute({
    request: jsonRequest("DELETE", undefined, "source-host"),
    response: cleaned.value,
    url: new URL("http://127.0.0.1/api/session-relocations/relocation-1/workspace/cleanup"),
    actions,
  });
  expect(JSON.parse(cleaned.body)).toEqual({ cleaned: true });
  expect(calls).toEqual([
    ["preflight", "relocation-1", "source-host", preflightBody],
    ["prepare", "relocation-1", "source-host", prepareBody],
    ["activate", "relocation-1", "source-host"],
    ["cleanup", "relocation-1", "source-host"],
  ]);

  await expect(
    handleSessionHttpRoute({
      request: jsonRequest("POST", prepareBody),
      response: fakeResponse().value,
      url: new URL("http://127.0.0.1/api/session-relocations/relocation-1/workspace/prepare"),
      actions,
    }),
  ).rejects.toMatchObject({ status: 403 });
});

test("workspace relocation preflight rejects a body missing a required field", async () => {
  await expect(
    handleSessionHttpRoute({
      request: jsonRequest(
        "POST",
        { sourceHostId: "source-host", targetPath: "/approved/target" },
        "source-host",
      ),
      response: fakeResponse().value,
      url: new URL("http://127.0.0.1/api/session-relocations/relocation-1/workspace/preflight"),
      actions: {
        preflightSessionWorkspaceRelocation: async () => ({}) as never,
      } as unknown as Parameters<typeof handleSessionHttpRoute>[0]["actions"],
    }),
  ).rejects.toMatchObject({ status: 400 });
});

test("workspace relocation preflight tolerates an unknown field from a differently-versioned peer daemon", async () => {
  const calls: unknown[] = [];
  const response = fakeResponse();
  await handleSessionHttpRoute({
    request: jsonRequest(
      "POST",
      {
        sourceHostId: "source-host",
        targetHostId: "target-host",
        targetPath: "/approved/target",
        repositoryIdentity: "https://github.com/agent-canvas/relocation.git",
        addedByNewerDaemon: "tolerated",
      },
      "source-host",
    ),
    response: response.value,
    url: new URL("http://127.0.0.1/api/session-relocations/relocation-1/workspace/preflight"),
    actions: {
      preflightSessionWorkspaceRelocation: async (id: string, request: unknown) => {
        calls.push(request);
        return { ready: true as const, targetPath: "/approved/target", repositoryIdentity: "" };
      },
    } as unknown as Parameters<typeof handleSessionHttpRoute>[0]["actions"],
  });
  expect((calls[0] as Record<string, unknown>).addedByNewerDaemon).toBe("tolerated");
});

test("signed provider-relocation legs stage, preflight, validate, activate, and roll back", async () => {
  const calls: unknown[] = [];
  const session = {
    id: "session-1",
    hostId: "target-host",
    contextId: "context-1",
    runtimeAdapter: "claude-code",
    status: "running",
    title: "Session",
    prompt: "Do the thing",
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
  };
  const target = { transport: "claude-pty" };
  const checkpoint = {
    schemaVersion: 1 as const,
    kind: "claude",
    operationId: "relocation-1",
    attempt: 0,
    sourceHostId: "source-host",
    targetHostId: "target-host",
    targetPlacementEpoch: 3,
    checkpointRef: "checkpoint-1",
    continuityMode: "exact",
    payload: { transcript: [] },
    payloadSizeBytes: 0,
    payloadSha256: "a".repeat(64),
  };
  const contextRequest = { operation, session, target, targetWorkspacePath: "/approved/target" };
  const actions = {
    stageSessionProviderRelocation: async (request: unknown, signedSourceHostId: string) => {
      calls.push(["stage", signedSourceHostId, request]);
      return { importRef: "import-1" };
    },
    preflightSessionProviderRelocation: async (request: unknown, signedSourceHostId: string) => {
      calls.push(["preflight", signedSourceHostId, request]);
      return { ready: true as const, target };
    },
    validateSessionProviderRelocation: async (request: unknown, signedSourceHostId: string) => {
      calls.push(["validate", signedSourceHostId, request]);
      return {};
    },
    activateSessionProviderRelocation: async (request: unknown, signedSourceHostId: string) => {
      calls.push(["activate", signedSourceHostId, request]);
      return {};
    },
    rollbackSessionProviderRelocation: async (request: unknown, signedSourceHostId: string) => {
      calls.push(["rollback", signedSourceHostId, request]);
      return { rolledBack: true as const };
    },
  } as unknown as Parameters<typeof handleSessionHttpRoute>[0]["actions"];

  const staged = fakeResponse();
  await handleSessionHttpRoute({
    request: jsonRequest("POST", { ...contextRequest, checkpoint }, "source-host"),
    response: staged.value,
    url: new URL("http://127.0.0.1/api/session-relocations/relocation-1/provider/stage"),
    actions,
  });
  expect(staged.status).toBe(201);

  for (const action of ["preflight", "validate", "activate"]) {
    const response = fakeResponse();
    await handleSessionHttpRoute({
      request: jsonRequest("POST", contextRequest, "source-host"),
      response: response.value,
      url: new URL(`http://127.0.0.1/api/session-relocations/relocation-1/provider/${action}`),
      actions,
    });
    expect(response.status).toBe(200);
  }

  const rolledBack = fakeResponse();
  await handleSessionHttpRoute({
    request: jsonRequest("DELETE", contextRequest, "source-host"),
    response: rolledBack.value,
    url: new URL("http://127.0.0.1/api/session-relocations/relocation-1/provider/rollback"),
    actions,
  });
  expect(JSON.parse(rolledBack.body)).toEqual({ rolledBack: true });
  expect(calls).toHaveLength(5);
});

test("provider-relocation stage rejects a body whose operation.id doesn't match the route", async () => {
  const session = {
    id: "session-1",
    hostId: "target-host",
    contextId: "context-1",
    runtimeAdapter: "claude-code",
    status: "running",
    title: "Session",
    prompt: "Do the thing",
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
  };
  await expect(
    handleSessionHttpRoute({
      request: jsonRequest(
        "POST",
        {
          operation: { ...operation, id: "some-other-operation" },
          session,
          target: { transport: "claude-pty" },
          targetWorkspacePath: "/approved/target",
          checkpoint: {
            schemaVersion: 1,
            kind: "claude",
            operationId: "relocation-1",
            attempt: 0,
            sourceHostId: "source-host",
            targetHostId: "target-host",
            targetPlacementEpoch: 3,
            checkpointRef: "checkpoint-1",
            continuityMode: "exact",
            payload: {},
            payloadSizeBytes: 0,
            payloadSha256: "a".repeat(64),
          },
        },
        "source-host",
      ),
      response: fakeResponse().value,
      url: new URL("http://127.0.0.1/api/session-relocations/relocation-1/provider/stage"),
      actions: {
        stageSessionProviderRelocation: async () => ({}) as never,
      } as unknown as Parameters<typeof handleSessionHttpRoute>[0]["actions"],
    }),
  ).rejects.toMatchObject({ status: 409 });
});

test("provider-relocation preflight rejects a body missing the required session record", async () => {
  await expect(
    handleSessionHttpRoute({
      request: jsonRequest(
        "POST",
        { operation, target: { transport: "claude-pty" }, targetWorkspacePath: "/approved/target" },
        "source-host",
      ),
      response: fakeResponse().value,
      url: new URL("http://127.0.0.1/api/session-relocations/relocation-1/provider/preflight"),
      actions: {
        preflightSessionProviderRelocation: async () => ({}) as never,
      } as unknown as Parameters<typeof handleSessionHttpRoute>[0]["actions"],
    }),
  ).rejects.toMatchObject({ status: 400 });
});

function jsonRequest(method: string, body?: unknown, signedHostId?: string) {
  const encoded = body === undefined ? "" : JSON.stringify(body);
  return Object.assign(Readable.from(encoded ? [encoded] : []), {
    method,
    headers: {
      "content-length": String(Buffer.byteLength(encoded)),
      ...(signedHostId ? { "x-agent-canvas-host-id": signedHostId } : {}),
    },
    socket: { remoteAddress: "127.0.0.1" },
  }) as IncomingMessage;
}

function fakeResponse() {
  const state = {
    status: 0,
    body: "",
    value: undefined as unknown as ServerResponse,
  };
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
