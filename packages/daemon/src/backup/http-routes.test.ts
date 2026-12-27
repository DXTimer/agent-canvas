import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { handleBackupHttpRoute } from "./http-routes";

const allowedOrigins = ["http://localhost:5173"];

test("content-bearing backup routes pass local archive requests without retaining passphrases", async () => {
  const calls: unknown[] = [];
  const actions = {
    exportContentBackup: async (body: unknown) => {
      calls.push({ operation: "export", body });
      return {
        archivePath: "/approved/content.acbackup",
        encryptedBytes: 42,
        manifest: { archiveId: "archive-1", blobs: [] },
      };
    },
    restoreContentBackup: async (body: unknown) => {
      calls.push({ operation: "restore", body });
      return {
        mode: "merge",
        archiveId: "archive-1",
        restoredBlobCount: 1,
        reusedBlobCount: 0,
        metadata: { ok: true, mode: "merge", importedAt: "", tables: {} },
      };
    },
  } as unknown as Parameters<typeof handleBackupHttpRoute>[0]["actions"];

  const exported = fakeResponse();
  expect(
    await handleBackupHttpRoute({
      request: request("POST", {
        archivePath: "/approved/content.acbackup",
        passphrase: "long-enough-secret",
      }),
      response: exported.value,
      url: new URL("http://127.0.0.1/api/backups/content/export"),
      actions,
      allowedOrigins,
    }),
  ).toBe(true);
  expect(exported.status).toBe(201);

  const restored = fakeResponse();
  await handleBackupHttpRoute({
    request: request("POST", {
      archivePath: "/approved/content.acbackup",
      passphrase: "long-enough-secret",
      mode: "merge",
    }),
    response: restored.value,
    url: new URL("http://127.0.0.1/api/backups/content/restore"),
    actions,
    allowedOrigins,
  });
  expect(restored.status).toBe(200);
  expect(calls).toEqual([
    {
      operation: "export",
      body: {
        archivePath: "/approved/content.acbackup",
        passphrase: "long-enough-secret",
      },
    },
    {
      operation: "restore",
      body: {
        archivePath: "/approved/content.acbackup",
        passphrase: "long-enough-secret",
        mode: "merge",
      },
    },
  ]);
});

test("clean content restore requires an explicit destructive confirmation", async () => {
  await expect(
    handleBackupHttpRoute({
      request: request("POST", {
        archivePath: "/approved/content.acbackup",
        passphrase: "long-enough-secret",
        mode: "clean",
      }),
      response: fakeResponse().value,
      url: new URL("http://127.0.0.1/api/backups/content/restore"),
      actions: {} as Parameters<typeof handleBackupHttpRoute>[0]["actions"],
      allowedOrigins,
    }),
  ).rejects.toMatchObject({ status: 400 });
});

test("backup routes reject browser requests from an unapproved origin before actions run", async () => {
  let called = false;
  await expect(
    handleBackupHttpRoute({
      request: request("POST", {}, "https://attacker.example"),
      response: fakeResponse().value,
      url: new URL("http://127.0.0.1/api/backups/export"),
      actions: {
        exportBackup: async () => {
          called = true;
          return {} as never;
        },
      } as unknown as Parameters<typeof handleBackupHttpRoute>[0]["actions"],
      allowedOrigins,
    }),
  ).rejects.toMatchObject({ status: 403 });
  expect(called).toBe(false);
});

test("backup origin checks do not intercept unrelated authenticated browser routes", async () => {
  for (const [method, path] of [
    ["POST", "/api/session-launches"],
    ["GET", "/api/sessions/session-one/approvals"],
  ]) {
    expect(
      await handleBackupHttpRoute({
        request: request(method, {}, "https://pilot.example.ts.net:8443"),
        response: fakeResponse().value,
        url: new URL(path, "http://127.0.0.1"),
        actions: {} as Parameters<typeof handleBackupHttpRoute>[0]["actions"],
        allowedOrigins,
      }),
    ).toBe(false);
  }
});

test("an empty export body is treated as no filter, same as an explicit {}", async () => {
  let receivedRequest: unknown = "unset";
  const response = fakeResponse();
  const emptyBodyRequest = Object.assign(Readable.from([]), {
    method: "POST",
    headers: { "content-length": "0" },
    socket: { remoteAddress: "127.0.0.1" },
  }) as IncomingMessage;
  expect(
    await handleBackupHttpRoute({
      request: emptyBodyRequest,
      response: response.value,
      url: new URL("http://127.0.0.1/api/backups/export"),
      actions: {
        exportBackup: async (body?: unknown) => {
          receivedRequest = body;
          return {} as never;
        },
      } as unknown as Parameters<typeof handleBackupHttpRoute>[0]["actions"],
      allowedOrigins,
    }),
  ).toBe(true);
  expect(response.status).toBe(200);
  expect(receivedRequest).toBeUndefined();
});

test("export rejects a scope value outside the closed local/fleet enum", async () => {
  await expect(
    handleBackupHttpRoute({
      request: request("POST", { scope: "not-a-real-scope" }),
      response: fakeResponse().value,
      url: new URL("http://127.0.0.1/api/backups/export"),
      actions: {
        exportBackup: async () => ({}) as never,
      } as unknown as Parameters<typeof handleBackupHttpRoute>[0]["actions"],
      allowedOrigins,
    }),
  ).rejects.toMatchObject({ status: 400 });
});

test("import accepts a well-formed bundle envelope without validating every table", async () => {
  const calls: unknown[] = [];
  const response = fakeResponse();
  expect(
    await handleBackupHttpRoute({
      request: request("POST", { bundle: { format: "agent-canvas-backup", tables: {} } }),
      response: response.value,
      url: new URL("http://127.0.0.1/api/backups/import"),
      actions: {
        importBackup: async (body: unknown) => {
          calls.push(body);
          return {} as never;
        },
      } as unknown as Parameters<typeof handleBackupHttpRoute>[0]["actions"],
      allowedOrigins,
    }),
  ).toBe(true);
  expect(response.status).toBe(200);
  expect(calls).toEqual([{ bundle: { format: "agent-canvas-backup", tables: {} } }]);
});

test("import rejects a bundle that is not an object (e.g. a bare string)", async () => {
  await expect(
    handleBackupHttpRoute({
      request: request("POST", { bundle: "not-an-object" }),
      response: fakeResponse().value,
      url: new URL("http://127.0.0.1/api/backups/import"),
      actions: {
        importBackup: async () => ({}) as never,
      } as unknown as Parameters<typeof handleBackupHttpRoute>[0]["actions"],
      allowedOrigins,
    }),
  ).rejects.toMatchObject({ status: 400 });
});

function request(method: string, body: unknown, origin?: string) {
  const encoded = JSON.stringify(body);
  const stream = Readable.from([encoded]);
  return Object.assign(stream, {
    method,
    headers: {
      "content-length": String(Buffer.byteLength(encoded)),
      ...(origin ? { origin } : {}),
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
