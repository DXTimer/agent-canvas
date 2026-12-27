import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { ChatGptConnection } from "@agent-canvas/shared";
import type { ManagedCredentialBroker } from "../integrations/managed-credential-broker";
import { ChatGptAccountsService } from "./chatgpt-accounts";
import type { ChatGptCredentials } from "./chatgpt-oauth";
import { DeploymentStore } from "./store";
const databases: Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});
function setup(earliestRefreshAt = Date.now() - 1000) {
  const db = new Database(":memory:");
  databases.push(db);
  const store = new DeploymentStore(db, "controller");
  const member = store.initialize("Test", "Owner", "http://127.0.0.1:43187").member!;
  let saved: ChatGptCredentials = {
    clientId: "issued-client",
    subject: "subject",
    hostId: "urn:uuid:367bfe98-e4eb-4d5f-b190-f3e9ca026b03",
    accessToken: "old-access",
    refreshToken: "one-use-refresh",
    idToken: "old-id",
    expiresAt: Date.now() - 1,
    earliestRefreshAt,
    scopes: ["chatgpt.tokens.use.direct"],
  };
  let failWrites = false,
    exchanges = 0,
    refreshError: string | undefined,
    revocations = 0;
  const broker: ManagedCredentialBroker = {
    status: () => ({ backend: "infisical", available: true, hostBound: false, portable: true }),
    allocateRef: () => "private-ref",
    read: () => ({ registration: JSON.stringify(saved) }),
    put: (_ref, fields) => {
      if (failWrites) throw new Error("vault unavailable");
      saved = JSON.parse(fields.registration!);
    },
    delete: () => {},
  };
  const metadata: ChatGptConnection = {
    id: "connection",
    ownerMemberId: member.id,
    label: "Personal",
    clientId: "issued-client",
    state: "connected",
    expiresAt: new Date(saved.expiresAt).toISOString(),
    isDefault: true,
  };
  db.prepare("INSERT INTO chatgpt_connections VALUES (?, ?, ?, ?)").run(
    metadata.id,
    member.id,
    JSON.stringify(metadata),
    "private-ref",
  );
  const fetcher = (async (url: unknown, init: RequestInit) => {
    if (String(url).endsWith("/revoke")) {
      revocations++;
      expect(String(init.body)).toContain(`token=${saved.refreshToken}`);
      expect(service.list(member.id)[0]!.state).toBe("disconnecting");
      return new Response(null, { status: 200 });
    }
    exchanges++;
    expect(String(init.body)).toContain("refresh_token=one-use-refresh");
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (refreshError) return Response.json({ error: refreshError }, { status: 400 });
    return Response.json({
      access_token: "new-access",
      refresh_token: "replacement-refresh",
      token_type: "Bearer",
      expires_in: 3600,
      earliest_refresh_at: Math.floor(Date.now() / 1000) + 3500,
      scope: "chatgpt.tokens.use.direct",
    });
  }) as typeof fetch;
  const service = new ChatGptAccountsService(store, broker, fetcher);
  return {
    service,
    store,
    member,
    db,
    saved: () => saved,
    exchanges: () => exchanges,
    revocations: () => revocations,
    refreshError: (value: string) => {
      refreshError = value;
    },
    failWrites: (value: boolean) => {
      failWrites = value;
    },
  };
}
test("sign-in persists an opaque OpenAI host identity across devices, accounts and service restarts", async () => {
  const trial = setup();
  const callback = "http://127.0.0.1:44188/api/chatgpt/oauth/callback";
  const first = new URL(
    (await trial.service.begin(trial.member.id, "laptop", callback)).authorizationUrl,
  ).searchParams.get("ext_agent_host_id")!;
  expect(first).toMatch(
    /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  const reopened = new DeploymentStore(trial.db, "controller");
  expect(reopened.chatGptHostId()).toBe(first);
  const restarted = new ChatGptAccountsService(reopened, trial.service.broker);
  expect(
    new URL(
      (await restarted.begin(trial.member.id, "desktop", callback)).authorizationUrl,
    ).searchParams.get("ext_agent_host_id"),
  ).toBe(first);
  expect(new DeploymentStore(trial.db, "other-controller").chatGptHostId()).not.toBe(first);
  const reconnect = new URL(
    (await restarted.begin(trial.member.id, "desktop", callback, "connection")).authorizationUrl,
  );
  expect(reconnect.searchParams.get("ext_agent_host_id")).toBe(trial.saved().hostId);
  expect(reconnect.searchParams.get("client_id")).toBe("issued-client");
});
test("concurrent requests consume a refresh token once and persist its replacement before releasing access", async () => {
  const trial = setup();
  const results = await Promise.all(
    Array.from({ length: 12 }, () => trial.service.access("connection")),
  );
  expect(trial.exchanges()).toBe(1);
  expect(results.every((result) => result.accessToken === "new-access")).toBe(true);
  expect(trial.saved().refreshToken).toBe("replacement-refresh");
  expect(JSON.stringify(trial.db.prepare("SELECT * FROM chatgpt_connections").all())).not.toContain(
    "replacement-refresh",
  );
});
test("disconnect waits for renewal, revokes its replacement, and blocks new leases", async () => {
  const trial = setup();
  const access = trial.service.access("connection").catch((error: Error) => error);
  await new Promise((resolve) => setTimeout(resolve, 1));
  const disconnected = trial.service.disconnect(trial.member.id, "connection");
  await expect(trial.service.access("connection")).rejects.toThrow("disconnected");
  await expect(
    trial.service.begin(
      trial.member.id,
      "controller",
      "http://127.0.0.1:8000/callback",
      "connection",
    ),
  ).rejects.toThrow("disconnected");
  expect(await access).toBeInstanceOf(Error);
  await disconnected;
  expect(trial.saved().refreshToken).toBe("replacement-refresh");
  expect(trial.revocations()).toBe(1);
  expect(trial.service.list(trial.member.id)).toEqual([]);
});
test("renewal failure does not undo a concurrent disconnect", async () => {
  const trial = setup();
  trial.refreshError("invalid_grant");
  const access = trial.service.access("connection").catch((error: Error) => error);
  await new Promise((resolve) => setTimeout(resolve, 1));
  await trial.service.disconnect(trial.member.id, "connection");
  expect(await access).toBeInstanceOf(Error);
  expect(trial.revocations()).toBe(1);
  expect(trial.service.list(trial.member.id)).toEqual([]);
});
test("an unreachable worker does not prevent revocation and produces a warning", async () => {
  const trial = setup();
  const result = await trial.service.disconnect(trial.member.id, "connection", async () => {
    throw new Error("worker offline");
  });
  expect(result.warning).toContain("unreachable worker");
  expect(trial.revocations()).toBe(1);
  expect(trial.service.list(trial.member.id)).toEqual([]);
});
test("refreshing credentials does not infer that a usage limit reset", async () => {
  const trial = setup();
  trial.store.claim("session", "running", trial.member.id);
  trial.store.attachAccount("running", "connection");
  trial.service.markUsageLimit("running");
  await trial.service.access("connection");
  expect(trial.service.list(trial.member.id)[0]!.state).toBe("usage-limit");
  trial.service.retryUsage(trial.member.id, "connection");
  expect(trial.service.select(trial.member.id)).toBe("connection");
});
test("refresh eligibility is honored even for an expired access token", async () => {
  const trial = setup(Date.now() + 60_000);
  await expect(trial.service.access("connection")).rejects.toThrow("not eligible");
  expect(trial.exchanges()).toBe(0);
});
test("vault failure never retries a consumed refresh token", async () => {
  const trial = setup();
  trial.failWrites(true);
  await expect(trial.service.access("connection")).rejects.toThrow("vault unavailable");
  expect(trial.service.list(trial.member.id)[0]!.state).toBe("needs-sign-in");
  trial.failWrites(false);
  expect((await trial.service.access("connection")).accessToken).toBe("new-access");
  expect(trial.exchanges()).toBe(1);
  expect(trial.service.list(trial.member.id)[0]!.state).toBe("connected");
});
test("rotation is off by default, restricted to the owner, and applies only to new jobs", () => {
  const trial = setup();
  expect(trial.service.rotateOnLimit(trial.member.id)).toBe(false);
  expect(() => trial.service.select("another-member", "connection")).toThrow();
  trial.store.claim("session", "running", trial.member.id);
  trial.store.attachAccount("running", "connection");
  trial.service.markUsageLimit("running");
  expect(() => trial.service.select(trial.member.id)).toThrow();
  const second = {
    ...trial.service.list(trial.member.id)[0]!,
    id: "second",
    state: "connected",
    isDefault: false,
  };
  trial.db
    .prepare("INSERT INTO chatgpt_connections VALUES (?, ?, ?, ?)")
    .run("second", trial.member.id, JSON.stringify(second), "other-private-ref");
  trial.service.setRotation(trial.member.id, true);
  expect(trial.service.select(trial.member.id)).toBe("second");
  expect(trial.store.accountForSession("running")).toBe("connection");
});
