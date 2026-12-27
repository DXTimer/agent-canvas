import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { HostRecord } from "@agent-canvas/shared";
import { handleHostHttpRoute } from "./http-routes";

const remoteHost: HostRecord = {
  id: "host-1",
  name: "sample host",
  address: "100.64.0.1:4790",
  daemonVersion: "1.0.0",
  capabilities: [],
  lastSeen: "2026-08-01T00:00:00.000Z",
  status: "online",
};

function baseActions() {
  return {
    localHostId: "local-host",
    listHosts: () => [{ ...remoteHost, reachableVia: "tailscale" as const }],
  } as unknown as Parameters<typeof handleHostHttpRoute>[0]["actions"];
}

test("pairing completion accepts an unrecognized field from a differently-versioned peer daemon", async () => {
  const calls: unknown[] = [];
  const actions = {
    ...baseActions(),
    completePairing: (body: unknown) => {
      calls.push(body);
      return { host: remoteHost, publicKey: "pub", proof: "proof" };
    },
  } as unknown as Parameters<typeof handleHostHttpRoute>[0]["actions"];

  const response = fakeResponse();
  expect(
    await handleHostHttpRoute({
      request: request("POST", {
        token: "pairing-token",
        host: remoteHost,
        publicKey: "pub-key",
        proof: "proof-value",
        newerPeerField: "added by a future daemon version",
      }),
      response: response.value,
      url: new URL("http://127.0.0.1/api/pairing/complete"),
      actions,
    }),
  ).toBe(true);
  expect(response.status).toBe(201);
  expect(calls).toHaveLength(1);
  expect((calls[0] as Record<string, unknown>).newerPeerField).toBe(
    "added by a future daemon version",
  );
});

test("pairing completion rejects a body missing a required field", async () => {
  await expect(
    handleHostHttpRoute({
      request: request("POST", { token: "pairing-token", publicKey: "pub-key" }),
      response: fakeResponse().value,
      url: new URL("http://127.0.0.1/api/pairing/complete"),
      actions: baseActions(),
    }),
  ).rejects.toMatchObject({ status: 400 });
});

test("registering a host rejects an unrecognized field (local browser caller, strict)", async () => {
  await expect(
    handleHostHttpRoute({
      request: request("POST", {
        address: "100.64.0.2:4790",
        user: "agent",
        auth: { kind: "password", value: "secret" },
        unexpectedField: "nope",
      }),
      response: fakeResponse().value,
      url: new URL("http://127.0.0.1/api/hosts"),
      actions: {
        ...baseActions(),
        registerHost: () => ({}) as never,
      } as unknown as Parameters<typeof handleHostHttpRoute>[0]["actions"],
    }),
  ).rejects.toMatchObject({ status: 400 });
});

test("registering a host accepts a well-shaped body", async () => {
  const calls: unknown[] = [];
  const response = fakeResponse();
  expect(
    await handleHostHttpRoute({
      request: request("POST", {
        address: "100.64.0.2:4790",
        user: "agent",
        auth: { kind: "password", value: "secret" },
      }),
      response: response.value,
      url: new URL("http://127.0.0.1/api/hosts"),
      actions: {
        ...baseActions(),
        registerHost: (body: unknown) => {
          calls.push(body);
          return Promise.resolve({ host: remoteHost });
        },
      } as unknown as Parameters<typeof handleHostHttpRoute>[0]["actions"],
    }),
  ).toBe(true);
  expect(response.status).toBe(201);
  expect(calls).toHaveLength(1);
});

test("bootstrap host request via the ad hoc SSH test route rejects a malformed sshAuth", async () => {
  const host = { ...remoteHost, reachableVia: "tailscale" as const };
  await expect(
    handleHostHttpRoute({
      request: request("POST", {
        address: "100.64.0.1:22",
        sshUser: "root",
        sshAuth: { kind: "not-a-real-kind" },
      }),
      response: fakeResponse().value,
      url: new URL(`http://127.0.0.1/api/hosts/${host.id}/test`),
      actions: {
        ...baseActions(),
        listHosts: () => [host],
        testSshConnection: () => ({ ok: true }),
      } as unknown as Parameters<typeof handleHostHttpRoute>[0]["actions"],
    }),
  ).rejects.toMatchObject({ status: 400 });
});

test("bootstrap host request via the ad hoc SSH test route accepts a well-shaped body", async () => {
  const host = { ...remoteHost, reachableVia: "tailscale" as const };
  const calls: unknown[] = [];
  const response = fakeResponse();
  expect(
    await handleHostHttpRoute({
      request: request("POST", {
        address: "100.64.0.1:22",
        sshUser: "root",
        sshAuth: { kind: "key", keyPathOrValue: "/home/root/.ssh/id_ed25519" },
      }),
      response: response.value,
      url: new URL(`http://127.0.0.1/api/hosts/${host.id}/test`),
      actions: {
        ...baseActions(),
        listHosts: () => [host],
        testSshConnection: (body: unknown, address: string) => {
          calls.push([body, address]);
          return { ok: true };
        },
      } as unknown as Parameters<typeof handleHostHttpRoute>[0]["actions"],
    }),
  ).toBe(true);
  expect(response.status).toBe(200);
  expect(calls).toHaveLength(1);
});

test("an empty body on the ad hoc SSH test route still falls back to a plain address test", async () => {
  const host = { ...remoteHost, reachableVia: "tailscale" as const };
  let addressTested: string | undefined;
  const response = fakeResponse();
  expect(
    await handleHostHttpRoute({
      request: Object.assign(Readable.from([]), {
        method: "POST",
        headers: { "content-length": "0" },
      }) as IncomingMessage,
      response: response.value,
      url: new URL(`http://127.0.0.1/api/hosts/${host.id}/test`),
      actions: {
        ...baseActions(),
        listHosts: () => [host],
        testHostAddress: (address: string) => {
          addressTested = address;
          return { ok: true };
        },
      } as unknown as Parameters<typeof handleHostHttpRoute>[0]["actions"],
    }),
  ).toBe(true);
  expect(response.status).toBe(200);
  expect(addressTested).toBe(host.address);
});

function request(method: string, body: unknown): IncomingMessage {
  const encoded = JSON.stringify(body);
  const stream = Readable.from([encoded]);
  return Object.assign(stream, {
    method,
    headers: { "content-length": String(Buffer.byteLength(encoded)) },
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
