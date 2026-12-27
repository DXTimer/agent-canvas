import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { generateKeyPairSync } from "node:crypto";
import {
  PROVIDER_PROFILES_CAPABILITY,
  claudeProfileKey,
  type HostRecord,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { httpError } from "../http";
import { signedRequestHeaders } from "../auth/signed-requests";
import { verifySignedRequestIfRequired } from "../auth/signed-mutations";
import { createProviderInstanceCrud } from "./provider-instance-crud";
import { createProviderProfilesHttp } from "./provider-profiles-http";
import { getProviderInstance, insertProviderInstance } from "./store";
import { createClaudeProfileStatusService } from "./provider-runtime/claude/claude-profile-status-service";
import { createClaudeProfileProbe } from "./provider-runtime/claude/claude-profile-probe";
import {
  INIT,
  USAGE,
  observationContext,
  profile,
} from "./provider-runtime/claude/claude-profile-status.test-fixture";

test("signed owning-host routes isolate duplicate slugs, manage the owner's catalog, and repeat read-only checks on the receiver", async () => {
  const keys = generateKeyPairSync("ed25519", {
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const peers = new Map<string, HostRecord>();
  let gatewayReadOnly = false;
  async function node(hostId: string) {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    const instance = profile("same-slug", hostId);
    instance.config.homePath = `/accounts/${hostId}`;
    insertProviderInstance(db, instance);
    let readonly = false,
      queries = 0;
    const assertWritable = () => {
      if (readonly) throw httpError(403, "Owner is read-only.");
    };
    const status = createClaudeProfileStatusService({
      hostId,
      now: Date.now,
      readProfile: (id) => getProviderInstance(db, id),
      resolve: async (p) => observationContext(p),
      probe: createClaudeProfileProbe({
        runQuery: ({ options }) => {
          queries++;
          expect(options.env?.CLAUDE_CONFIG_DIR).toBe(`/accounts/${hostId}`);
          return {
            initializationResult: async () => INIT,
            usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => USAGE,
            close: () => {},
          };
        },
      }),
      assertCanCheck: assertWritable,
    });
    const catalog = createProviderInstanceCrud({
      db,
      hostId,
      now: () => new Date().toISOString(),
      assertWritable,
      onInvalidate: (id) => status.invalidate(id),
    });
    const route = createProviderProfilesHttp({
      hostId,
      catalog,
      status,
      findHost: (id) => peers.get(id),
      assertHostWritable: () => {
        if (gatewayReadOnly) throw httpError(403, "Gateway refuses writes.");
      },
      fetchRemote: async (host, path, init) => {
        const target = host.address + path;
        return fetch(target, {
          ...init,
          headers: signedRequestHeaders({
            targetUrl: target,
            init,
            hostId,
            privateKey: keys.privateKey,
            timestamp: new Date().toISOString(),
            nonce: crypto.randomUUID(),
          }),
        });
      },
    });
    const server = createServer((request, response) => {
      void (async () => {
        const url = new URL(request.url!, "http://host");
        await verifySignedRequestIfRequired(request, url, (id) =>
          peers.has(id) ? { publicKey: keys.publicKey } : undefined,
        );
        if (!(await route(request, response, url))) {
          response.statusCode = 404;
          response.end();
        }
      })().catch((error) => {
        response.statusCode = error.status ?? 500;
        response.end(JSON.stringify({ error: error.message }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    peers.set(hostId, {
      id: hostId,
      name: hostId,
      address,
      daemonVersion: "test",
      status: "online",
      lastSeen: "",
      capabilities: [
        { id: PROVIDER_PROFILES_CAPABILITY, label: "Profiles", available: true, values: ["1"] },
      ],
    });
    return {
      db,
      address,
      status,
      queries: () => queries,
      readonly: () => {
        readonly = true;
      },
      close: async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        db.close();
      },
    };
  }
  const left = await node("left"),
    right = await node("right");
  const statusPath = "/api/provider-instances/same-slug/claude-status?hostId=right";
  const post = (path: string, body: unknown) =>
    fetch(left.address + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    const unknown = await fetch(left.address + statusPath);
    expect(unknown.headers.get("cache-control")).toBe("no-store");
    expect(await unknown.json()).toMatchObject({
      profile: { hostId: "right", instanceId: "same-slug" },
      account: { state: "unknown" },
    });
    expect(right.queries()).toBe(0);
    const checked = await post(statusPath, {});
    expect(checked.status).toBe(200);
    expect(await checked.json()).toMatchObject({
      profile: { hostId: "right", instanceId: "same-slug" },
      account: { state: "current" },
      quota: { state: "current" },
    });
    expect(right.queries()).toBe(1);
    expect(left.queries()).toBe(0);
    expect(claudeProfileKey({ hostId: "right", instanceId: "same-slug" })).not.toBe(
      claudeProfileKey({ hostId: "left", instanceId: "same-slug" }),
    );
    expect(
      (await post(statusPath, { env: { ANTHROPIC_API_KEY: "must-not-forward" } })).status,
    ).toBe(400);
    expect(
      (await fetch(left.address + "/api/provider-instances/same-slug/claude-status?hostId=missing"))
        .status,
    ).toBe(404);
    const created = await post("/api/hosts/right/provider-instances", {
      id: "new-profile",
      hostId: "right",
      kind: "claude-code",
      transport: "claude-sdk",
      label: "Right profile",
      config: {},
    });
    expect(created.status).toBe(201);
    expect(getProviderInstance(right.db, "new-profile")?.hostId).toBe("right");
    expect(getProviderInstance(left.db, "new-profile")).toBeUndefined();
    const patched = await fetch(left.address + "/api/hosts/right/provider-instances/new-profile", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: "Renamed" }),
    });
    expect(patched.status).toBe(200);
    expect(getProviderInstance(right.db, "new-profile")?.label).toBe("Renamed");
    expect(
      (
        await fetch(left.address + "/api/hosts/right/provider-instances/new-profile", {
          method: "DELETE",
        })
      ).status,
    ).toBe(200);
    expect(getProviderInstance(right.db, "new-profile")).toBeUndefined();
    expect(
      (
        await post("/api/provider-instances?hostId=right", {
          id: "wrong",
          hostId: "left",
          kind: "claude-code",
          transport: "claude-sdk",
          label: "Wrong",
        })
      ).status,
    ).toBe(409);
    gatewayReadOnly = true;
    expect((await post(statusPath, {})).status).toBe(403);
    gatewayReadOnly = false;
    right.readonly();
    expect((await post(statusPath, {})).status).toBe(403);
    expect(
      (
        await post("/api/provider-instances?hostId=right", {
          id: "denied",
          kind: "claude-code",
          transport: "claude-sdk",
          label: "Denied",
        })
      ).status,
    ).toBe(403);
    expect((await fetch(left.address + statusPath)).status).toBe(200);
    expect(right.queries()).toBe(1);
    insertProviderInstance(left.db, profile("foreign-row", "right"));
    expect(
      (
        await fetch(left.address + "/api/hosts/left/provider-instances/foreign-row", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ label: "Must not edit" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(left.address + "/api/hosts/left/provider-instances/foreign-row", {
          method: "DELETE",
        })
      ).status,
    ).toBe(403);
    expect(getProviderInstance(left.db, "foreign-row")?.label).toBe("foreign-row");
    peers.get("right")!.capabilities = [];
    expect((await fetch(left.address + statusPath)).status).toBe(409);
    expect((await post(statusPath, {})).status).toBe(409);
    expect(left.queries()).toBe(0);
  } finally {
    await left.close();
    await right.close();
  }
});

test("profile status GETs and POSTs outside loopback require a signed caller", async () => {
  for (const method of ["GET", "POST"])
    await expect(
      verifySignedRequestIfRequired(
        { method, headers: {}, socket: { remoteAddress: "100.93.1.1" } } as IncomingMessage,
        new URL("http://host/api/provider-instances/work/claude-status"),
        () => undefined,
      ),
    ).rejects.toMatchObject({ status: 401 });
});
