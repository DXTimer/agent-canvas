import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { initializeDaemonDatabase } from "../db/schema";
import { createIntegrationAuthorizations } from "./authorizations";
import { createIntegrationCatalog } from "./catalog";
import type { HostCredentialBroker, SecretFields } from "./credential-broker";
import { createIntegrationFulfillment } from "./fulfillment";
import { createIntegrationOAuth, oauthPayloadDigest } from "./oauth";

const AT = "2026-07-18T18:00:00.000Z";

function harness() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  let timestamp = AT;
  const now = () => timestamp;
  const catalog = createIntegrationCatalog({
    db,
    hostId: "host-1",
    now,
    assertLocalWritable: () => undefined,
  });
  const authorizations = createIntegrationAuthorizations({
    db,
    catalog,
    now,
    assertLocalWritable: () => undefined,
  });
  const plan = catalog.proposeSetup({
    objective: "Read Linear issues with user-approved OAuth",
    definitionId: "linear",
    instanceLabel: "Product Linear",
    routeId: "native-linear-oauth",
    capabilityProfileIds: ["read-content-oauth"],
    config: { apiBaseUrl: "https://api.linear.app", oauthClientId: "linear-client-1" },
    requestSurface: "agent_mcp_api",
  });
  const authorization = authorizations.createRequest(plan.id);
  const requirement = authorization.requirements[0];
  const secrets = new Map<string, SecretFields>();
  let sequence = 0;
  const broker: HostCredentialBroker = {
    status: () => ({
      backend: "macos_keychain",
      available: true,
      hostBound: true,
      portable: false,
    }),
    allocateRef: () => `oauth-secret-${++sequence}`,
    put: (ref, value) => secrets.set(ref, structuredClone(value)),
    read: (ref) => structuredClone(secrets.get(ref) ?? {}),
    delete: (ref) => {
      secrets.delete(ref);
    },
  };
  const fulfillment = createIntegrationFulfillment({
    db,
    hostId: "host-1",
    catalog,
    authorizations,
    humanControl: {} as never,
    broker,
    now,
    assertLocalWritable: () => undefined,
  });
  const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
  let failFetch = false;
  let omitScope = false;
  const oauth = createIntegrationOAuth({
    db,
    hostId: "host-1",
    redirectUri: "http://127.0.0.1:4127/api/integrations/oauth/callback",
    catalog,
    authorizations,
    fulfillment,
    humanControl: {
      verifyPresence: async () => ({ credentialId: "human-1", targetHostId: "host-1" }),
    } as never,
    broker,
    now,
    fetchImpl: (async (url, init) => {
      fetchCalls.push({ url: String(url), init });
      if (failFetch) return new Response('{"error":"invalid_grant"}', { status: 401 });
      return Response.json({
        access_token: "provider-access-token",
        refresh_token: "provider-refresh-token",
        token_type: "Bearer",
        expires_in: 3600,
        ...(omitScope ? {} : { scope: "read" }),
      });
    }) as typeof fetch,
  });
  const salt = "a".repeat(64);
  const payloadDigest = oauthPayloadDigest(salt, {
    authorizationRequestId: authorization.request.id,
    setupPlanId: plan.id,
    requirementId: requirement.id,
    definitionId: "linear",
    definitionVersion: 3,
    clientId: "linear-client-1",
    redirectUri: "http://127.0.0.1:4127/api/integrations/oauth/callback",
    scopes: ["read"],
  });
  return {
    db,
    oauth,
    authorization,
    authorizations,
    secrets,
    fulfillment,
    fetchCalls,
    salt,
    payloadDigest,
    setNow: (value: string) => (timestamp = value),
    failNextFetch: () => (failFetch = true),
    omitTokenScope: () => (omitScope = true),
  };
}

describe("integration OAuth", () => {
  test("accepts omitted scope when authorization and refresh grants are unchanged", async () => {
    const { oauth, authorization, salt, payloadDigest, omitTokenScope, setNow, fulfillment } =
      harness();
    omitTokenScope();
    const begun = await oauth.begin("http://127.0.0.1:5173", authorization.request.id, {
      challengeId: "challenge-1",
      presenceResponse: {},
      actionDigest: "b".repeat(64),
      payloadDigest,
      payloadSalt: salt,
    });
    const state = new URL(begun.authorizationUrl).searchParams.get("state")!;
    const completed = await oauth.complete(state, "provider-code");
    setNow("2026-07-18T18:56:00.000Z");
    expect(await oauth.refreshDueBindings()).toEqual([
      { bindingId: completed.bindings[0].id, state: "refreshed" },
    ]);
    expect(fulfillment.getBinding(completed.bindings[0].id)?.state).toBe("active");
  });

  test("binds PKCE state to human presence and keeps transient/provider tokens out of SQLite", async () => {
    const {
      db,
      oauth,
      authorization,
      secrets,
      fulfillment,
      fetchCalls,
      salt,
      payloadDigest,
      setNow,
    } = harness();
    const begun = await oauth.begin("http://127.0.0.1:5173", authorization.request.id, {
      challengeId: "challenge-1",
      presenceResponse: {},
      actionDigest: "b".repeat(64),
      payloadDigest,
      payloadSalt: salt,
    });
    const authorizationUrl = new URL(begun.authorizationUrl);
    const state = authorizationUrl.searchParams.get("state")!;
    expect(authorizationUrl).toMatchObject({
      origin: "https://linear.app",
      pathname: "/oauth/authorize",
    });
    expect(authorizationUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorizationUrl.searchParams.get("scope")).toBe("read");
    const sqlite = JSON.stringify(
      db.prepare("SELECT * FROM integration_oauth_flows").get() as Record<string, unknown>,
    );
    expect(sqlite).not.toContain(state);
    expect(sqlite).not.toContain("code_verifier");
    expect(secrets.size).toBe(1);

    const completed = await oauth.complete(state, "provider-code");
    expect(fetchCalls).toHaveLength(1);
    expect(String(fetchCalls[0].init?.body)).toContain("code_verifier=");
    expect(completed.bindings).toHaveLength(1);
    expect(completed.bindings[0]).toMatchObject({
      state: "active",
      expiresAt: "2026-07-18T19:00:00.000Z",
      subject: { provider: "linear" },
    });
    expect(await fulfillment.readBindingSecret(completed.bindings[0].id)).toEqual({
      access_token: "provider-access-token",
      refresh_token: "provider-refresh-token",
      token_type: "Bearer",
    });
    expect(secrets.size).toBe(1);
    expect(oauth.listFlows()[0].state).toBe("completed");
    expect(JSON.stringify(db.prepare("SELECT * FROM integration_oauth_flows").get())).not.toContain(
      "provider-access-token",
    );
    expect(
      JSON.stringify(db.prepare("SELECT * FROM integration_authorization_bindings").get()),
    ).not.toContain("provider-refresh-token");

    setNow("2026-07-18T18:56:00.000Z");
    expect(await oauth.refreshDueBindings()).toEqual([
      { bindingId: completed.bindings[0].id, state: "refreshed" },
    ]);
    expect(fulfillment.getBinding(completed.bindings[0].id)).toMatchObject({
      state: "active",
      expiresAt: "2026-07-18T19:56:00.000Z",
      lastRefreshAt: "2026-07-18T18:56:00.000Z",
    });
    expect(fetchCalls).toHaveLength(2);
    expect(String(fetchCalls[1].init?.body)).toContain("grant_type=refresh_token");
  });

  test("expires unused flows and rejects payload substitution before opening a browser flow", async () => {
    const { oauth, authorization, secrets, salt, payloadDigest, setNow } = harness();
    await expect(
      oauth.begin("http://127.0.0.1:5173", authorization.request.id, {
        challengeId: "challenge-1",
        presenceResponse: {},
        actionDigest: "b".repeat(64),
        payloadDigest: "c".repeat(64),
        payloadSalt: salt,
      }),
    ).rejects.toThrow("payload changed");
    expect(secrets.size).toBe(0);

    await oauth.begin("http://127.0.0.1:5173", authorization.request.id, {
      challengeId: "challenge-1",
      presenceResponse: {},
      actionDigest: "b".repeat(64),
      payloadDigest,
      payloadSalt: salt,
    });
    setNow("2026-07-18T18:11:00.000Z");
    expect(oauth.listFlows()[0].state).toBe("expired");
    expect(secrets.size).toBe(0);
  });

  test("reconciles an exchange interrupted by daemon restart without retaining PKCE material", async () => {
    const { db, oauth, authorization, secrets, salt, payloadDigest } = harness();
    const begun = await oauth.begin("http://127.0.0.1:5173", authorization.request.id, {
      challengeId: "challenge-1",
      presenceResponse: {},
      actionDigest: "b".repeat(64),
      payloadDigest,
      payloadSalt: salt,
    });
    db.prepare("UPDATE integration_oauth_flows SET state = 'exchanging' WHERE id = ?").run(
      begun.flow.id,
    );
    expect(await oauth.reconcile()).toEqual({ interrupted: 1 });
    expect(oauth.getFlow(begun.flow.id)).toMatchObject({
      state: "failed",
      error: "OAuth exchange was interrupted; start a new authorization flow.",
    });
    expect(secrets.size).toBe(0);
  });

  test("degrades a binding and creates fresh human attention when refresh fails", async () => {
    const {
      oauth,
      authorization,
      authorizations,
      fulfillment,
      salt,
      payloadDigest,
      setNow,
      failNextFetch,
    } = harness();
    const begun = await oauth.begin("http://127.0.0.1:5173", authorization.request.id, {
      challengeId: "challenge-1",
      presenceResponse: {},
      actionDigest: "b".repeat(64),
      payloadDigest,
      payloadSalt: salt,
    });
    const completed = await oauth.complete(
      new URL(begun.authorizationUrl).searchParams.get("state")!,
      "provider-code",
    );
    setNow("2026-07-18T18:56:00.000Z");
    failNextFetch();
    expect(await oauth.refreshDueBindings()).toEqual([
      { bindingId: completed.bindings[0].id, state: "needs_reauthentication" },
    ]);
    expect(fulfillment.getBinding(completed.bindings[0].id)).toMatchObject({
      state: "needs_reauthentication",
      reauthenticationReason: "OAuth refresh failed; user authorization is required.",
    });
    expect(
      authorizations.listRequests().filter((request) => request.state === "awaiting_user"),
    ).toHaveLength(1);
  });
});
