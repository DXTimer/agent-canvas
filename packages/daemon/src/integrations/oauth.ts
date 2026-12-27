import { createHash, randomBytes, randomUUID } from "node:crypto";
import type {
  BeginIntegrationOAuthRequest,
  BeginIntegrationOAuthResponse,
  IntegrationOAuthFlowRecord,
  IntegrationOAuthReviewPayload,
} from "@agent-canvas/shared";
import type { createHumanControl } from "../auth/human-control";
import type { createIntegrationAuthorizations } from "./authorizations";
import type { ManagedCredentialBroker } from "./managed-credential-broker";
import type { createIntegrationFulfillment } from "./fulfillment";
import type { createIntegrationCatalog } from "./catalog";

type Statement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};
type Database = { exec(sql: string): unknown; prepare(sql: string): Statement };

export function createIntegrationOAuth({
  db,
  hostId,
  redirectUri,
  catalog,
  authorizations,
  fulfillment,
  humanControl,
  broker,
  now,
  fetchImpl = fetch,
}: {
  db: Database;
  hostId: string;
  redirectUri: string;
  catalog: ReturnType<typeof createIntegrationCatalog>;
  authorizations: ReturnType<typeof createIntegrationAuthorizations>;
  fulfillment: ReturnType<typeof createIntegrationFulfillment>;
  humanControl: ReturnType<typeof createHumanControl>;
  broker: ManagedCredentialBroker;
  now: () => string;
  fetchImpl?: typeof fetch;
}) {
  const refreshing = new Set<string>();
  const listFlows = (): IntegrationOAuthFlowRecord[] => {
    expireFlows();
    return (
      db.prepare("SELECT * FROM integration_oauth_flows ORDER BY created_at DESC").all() as Record<
        string,
        unknown
      >[]
    ).map(flowFromRow);
  };

  const begin = async (
    origin: string,
    authorizationRequestId: string,
    input: BeginIntegrationOAuthRequest,
  ): Promise<BeginIntegrationOAuthResponse> => {
    if (!broker.status().available) throw new Error("Host credential broker is unavailable.");
    const context = requireOAuthContext(authorizationRequestId);
    const expectedDigest = oauthPayloadDigest(input.payloadSalt, review(authorizationRequestId));
    if (input.payloadDigest !== expectedDigest) {
      throw new Error("OAuth authorization payload changed after user review.");
    }
    const presence = await humanControl.verifyPresence(origin, {
      challengeId: input.challengeId,
      response: input.presenceResponse,
      action: "complete_oauth",
      authorizationRequestId,
      actionDigest: input.actionDigest,
      payloadDigest: input.payloadDigest,
      payloadSalt: input.payloadSalt,
    });
    if (presence.targetHostId !== hostId) throw new Error("OAuth approval targets another host.");

    await cancelOpenFlows(authorizationRequestId);
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(48).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const flowId = randomUUID();
    const secretRef = broker.allocateRef();
    const timestamp = now();
    const expiresAt = new Date(Date.parse(timestamp) + 10 * 60_000).toISOString();
    const authorizationUrl = new URL(context.profile.oauth!.authorizationUrl);
    authorizationUrl.searchParams.set("response_type", "code");
    authorizationUrl.searchParams.set("client_id", context.clientId);
    authorizationUrl.searchParams.set("redirect_uri", redirectUri);
    authorizationUrl.searchParams.set("scope", context.requirement.scopes.join(","));
    authorizationUrl.searchParams.set("state", state);
    authorizationUrl.searchParams.set("code_challenge", challenge);
    authorizationUrl.searchParams.set("code_challenge_method", "S256");

    db.prepare(
      `INSERT INTO credential_broker_entries
       (secret_ref, state, binding_id, created_at, updated_at)
       VALUES (?, 'staging', ?, ?, ?)`,
    ).run(secretRef, `oauth-flow:${flowId}`, timestamp, timestamp);
    try {
      await broker.put(secretRef, { state, code_verifier: verifier });
      db.exec("BEGIN IMMEDIATE");
      db.prepare(
        `INSERT INTO integration_oauth_flows (
          id, authorization_request_id, requirement_id, setup_plan_id, host_id,
          state, state_digest, verifier_secret_ref, human_credential_id, authorization_url, redirect_uri,
          expires_at, created_at, updated_at, completed_at, error
        ) VALUES (?, ?, ?, ?, ?, 'awaiting_provider', ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
      ).run(
        flowId,
        authorizationRequestId,
        context.requirement.id,
        context.plan.id,
        hostId,
        digest(state),
        secretRef,
        presence.credentialId,
        `${authorizationUrl.origin}${authorizationUrl.pathname}`,
        redirectUri,
        expiresAt,
        timestamp,
        timestamp,
      );
      db.prepare(
        "UPDATE credential_broker_entries SET state = 'active', updated_at = ? WHERE secret_ref = ?",
      ).run(timestamp, secretRef);
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Preserve the original transaction failure; broker cleanup still runs below.
      }
      await cleanupSecret(secretRef);
      throw error;
    }
    const flow = getFlow(flowId)!;
    return { flow, authorizationUrl: authorizationUrl.toString() };
  };

  const review = (authorizationRequestId: string): IntegrationOAuthReviewPayload => {
    const context = requireOAuthContext(authorizationRequestId);
    return {
      authorizationRequestId,
      setupPlanId: context.plan.id,
      requirementId: context.requirement.id,
      definitionId: context.definition.id,
      definitionVersion: context.definition.version,
      clientId: context.clientId,
      redirectUri,
      scopes: [...context.requirement.scopes],
    };
  };

  const complete = async (state: string, code: string) => {
    if (!/^[A-Za-z0-9_-]{32,256}$/.test(state) || !code || code.length > 4096) {
      throw new Error("OAuth callback parameters are invalid.");
    }
    expireFlows();
    const row = db
      .prepare("SELECT * FROM integration_oauth_flows WHERE state_digest = ?")
      .get(digest(state)) as Record<string, unknown> | undefined;
    if (!row || row.state !== "awaiting_provider" || row.host_id !== hostId) {
      throw new Error("OAuth flow is unavailable or expired.");
    }
    const flow = flowFromRow(row);
    const context = requireOAuthContext(flow.authorizationRequestId);
    const secretRef = String(row.verifier_secret_ref);
    const transient = await broker.read(secretRef);
    if (transient.state !== state || !transient.code_verifier) {
      throw new Error("OAuth callback state does not match its host-local verifier.");
    }
    db.prepare(
      "UPDATE integration_oauth_flows SET state = 'exchanging', updated_at = ? WHERE id = ? AND state = 'awaiting_provider'",
    ).run(now(), flow.id);
    try {
      const token = await exchangeToken(fetchImpl, context.profile.oauth!.tokenUrl, {
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: context.clientId,
        code_verifier: transient.code_verifier,
      });
      if (token.scope !== undefined) {
        const returnedScopes = parseScopes(token.scope);
        if (context.requirement.scopes.some((scope) => !returnedScopes.has(scope))) {
          throw new Error("OAuth provider did not grant the requested minimum scopes.");
        }
      }
      const expiresIn = boundedExpiresIn(token.expires_in);
      const response = await fulfillment.persistOAuth({
        authorizationRequestId: flow.authorizationRequestId,
        requirementId: flow.requirementId,
        tokens: {
          access_token: requiredToken(token.access_token),
          refresh_token: requiredToken(token.refresh_token),
          token_type: String(token.token_type ?? ""),
        },
        subject: { provider: context.definition.id },
        expiresAt: new Date(Date.parse(now()) + expiresIn * 1_000).toISOString(),
        humanCredentialId: String(row.human_credential_id),
      });
      const timestamp = now();
      db.prepare(
        `UPDATE integration_oauth_flows
         SET state = 'completed', updated_at = ?, completed_at = ?, error = NULL WHERE id = ?`,
      ).run(timestamp, timestamp, flow.id);
      await cleanupSecret(secretRef);
      return response;
    } catch {
      db.prepare(
        `UPDATE integration_oauth_flows
         SET state = 'failed', updated_at = ?, error = ? WHERE id = ?`,
      ).run(now(), "OAuth provider exchange failed; start a new authorization flow.", flow.id);
      await cleanupSecret(secretRef);
      throw new Error("OAuth provider exchange failed; start a new authorization flow.");
    } finally {
      for (const key of Object.keys(transient)) transient[key] = "";
    }
  };

  const refreshDueBindings = async () => {
    const dueAt = new Date(Date.parse(now()) + 5 * 60_000).toISOString();
    const rows = db
      .prepare(
        `SELECT binding.*, requirement.setup_plan_id
         FROM integration_authorization_bindings binding
         JOIN integration_authorization_requirements requirement
           ON requirement.id = binding.requirement_id
         WHERE requirement.method = 'oauth_expiring'
           AND binding.state = 'active'
           AND binding.expires_at IS NOT NULL
           AND binding.expires_at <= ?`,
      )
      .all(dueAt) as Record<string, unknown>[];
    const results: Array<{ bindingId: string; state: "refreshed" | "needs_reauthentication" }> = [];
    for (const row of rows) {
      const bindingId = String(row.id);
      if (refreshing.has(bindingId)) continue;
      refreshing.add(bindingId);
      let secret: Record<string, string> | undefined;
      try {
        const plan = catalog.getSetupPlan(String(row.setup_plan_id));
        const definition = plan ? catalog.getDefinition(plan.definitionId) : undefined;
        const profile = definition?.authorizationProfiles.find(
          (candidate) => candidate.id === String(row.authorization_profile_id),
        );
        if (!plan || !profile?.oauth) throw new Error("OAuth refresh metadata is unavailable.");
        const clientId = plan.config[profile.oauth.clientIdConfigField];
        if (typeof clientId !== "string" || !clientId)
          throw new Error("OAuth client id is unavailable.");
        secret = await fulfillment.readBindingSecret(bindingId);
        const token = await exchangeToken(fetchImpl, profile.oauth.tokenUrl, {
          grant_type: "refresh_token",
          refresh_token: requiredToken(secret.refresh_token),
          client_id: clientId,
        });
        const requiredScopes = JSON.parse(String(row.scopes_json)) as string[];
        if (token.scope !== undefined) {
          const returnedScopes = parseScopes(token.scope);
          if (requiredScopes.some((scope) => !returnedScopes.has(scope))) {
            throw new Error("OAuth refresh narrowed required scopes.");
          }
        }
        const replacement = {
          access_token: requiredToken(token.access_token),
          refresh_token: requiredToken(token.refresh_token),
          token_type: String(token.token_type ?? ""),
        };
        if (replacement.token_type.toLowerCase() !== "bearer") {
          throw new Error("OAuth refresh token type is invalid.");
        }
        const timestamp = now();
        const expiresAt = new Date(
          Date.parse(timestamp) + boundedExpiresIn(token.expires_in) * 1_000,
        ).toISOString();
        await broker.put(String(row.secret_ref), replacement);
        db.prepare(
          `UPDATE integration_authorization_bindings
           SET expires_at = ?, last_refresh_at = ?, last_verified_at = ?,
               reauthentication_reason = NULL, updated_at = ?
           WHERE id = ? AND state = 'active'`,
        ).run(expiresAt, timestamp, timestamp, timestamp, bindingId);
        results.push({ bindingId, state: "refreshed" });
      } catch {
        fulfillment.recordVerification(bindingId, {
          state: "needs_reauthentication",
          reason: "OAuth refresh failed; user authorization is required.",
        });
        try {
          authorizations.createRequest(String(row.setup_plan_id));
        } catch {
          // The degraded binding itself remains high-priority attention even if a new request cannot be created.
        }
        results.push({ bindingId, state: "needs_reauthentication" });
      } finally {
        if (secret) for (const key of Object.keys(secret)) secret[key] = "";
        refreshing.delete(bindingId);
      }
    }
    return results;
  };

  const reconcile = async () => {
    const interrupted = db
      .prepare(
        "SELECT id, verifier_secret_ref FROM integration_oauth_flows WHERE state = 'exchanging'",
      )
      .all() as Array<{ id: string; verifier_secret_ref: string }>;
    for (const row of interrupted) {
      db.prepare(
        `UPDATE integration_oauth_flows
         SET state = 'failed', updated_at = ?, error = ? WHERE id = ?`,
      ).run(now(), "OAuth exchange was interrupted; start a new authorization flow.", row.id);
      await cleanupSecret(String(row.verifier_secret_ref));
    }
    expireFlows();
    return { interrupted: interrupted.length };
  };

  function requireOAuthContext(authorizationRequestId: string) {
    const request = authorizations.getRequest(authorizationRequestId);
    if (!request || request.state !== "awaiting_user") {
      throw new Error("OAuth authorization request is not awaiting a human.");
    }
    const plan = catalog.getSetupPlan(request.setupPlanId);
    const definition = plan ? catalog.getDefinition(plan.definitionId) : undefined;
    if (!plan || !definition || plan.hostId !== hostId)
      throw new Error("OAuth setup is unavailable.");
    const requirements = authorizations
      .listRequirements(plan.id)
      .filter((requirement) => request.requirementIds.includes(requirement.id));
    if (requirements.length !== 1 || requirements[0].method !== "oauth_expiring") {
      throw new Error("OAuth flow requires exactly one OAuth authorization profile.");
    }
    const requirement = requirements[0];
    const profile = definition.authorizationProfiles.find(
      (candidate) => candidate.id === requirement.authorizationProfileId,
    );
    if (!profile?.oauth) throw new Error("OAuth provider metadata is unavailable.");
    const clientId = plan.config[profile.oauth.clientIdConfigField];
    if (typeof clientId !== "string" || !clientId || clientId.length > 512) {
      throw new Error("OAuth client id is missing from non-secret integration configuration.");
    }
    return {
      request,
      plan,
      definition,
      requirement,
      profile,
      clientId,
    };
  }

  function getFlow(id: string) {
    const row = db.prepare("SELECT * FROM integration_oauth_flows WHERE id = ?").get(id);
    return row ? flowFromRow(row as Record<string, unknown>) : undefined;
  }

  async function cancelOpenFlows(requestId: string) {
    const rows = db
      .prepare(
        "SELECT verifier_secret_ref FROM integration_oauth_flows WHERE authorization_request_id = ? AND state = 'awaiting_provider'",
      )
      .all(requestId) as Array<{ verifier_secret_ref: string }>;
    db.prepare(
      `UPDATE integration_oauth_flows SET state = 'cancelled', updated_at = ?
       WHERE authorization_request_id = ? AND state = 'awaiting_provider'`,
    ).run(now(), requestId);
    for (const candidate of rows) await cleanupSecret(String(candidate.verifier_secret_ref));
  }

  function expireFlows() {
    const rows = db
      .prepare(
        "SELECT id, verifier_secret_ref FROM integration_oauth_flows WHERE state = 'awaiting_provider' AND expires_at <= ?",
      )
      .all(now()) as Array<{ id: string; verifier_secret_ref: string }>;
    for (const row of rows) {
      db.prepare(
        "UPDATE integration_oauth_flows SET state = 'expired', updated_at = ? WHERE id = ?",
      ).run(now(), row.id);
      void cleanupSecret(String(row.verifier_secret_ref));
    }
  }

  async function cleanupSecret(secretRef: string) {
    try {
      await broker.delete(secretRef);
      db.prepare("DELETE FROM credential_broker_entries WHERE secret_ref = ?").run(secretRef);
    } catch {
      db.prepare(
        "UPDATE credential_broker_entries SET state = 'cleanup_pending', updated_at = ? WHERE secret_ref = ?",
      ).run(now(), secretRef);
    }
  }

  return {
    review,
    begin,
    complete,
    getFlow,
    listFlows,
    expireFlows,
    refreshDueBindings,
    reconcile,
  };
}

function parseScopes(value: unknown) {
  return new Set(String(value).split(/[ ,]+/).filter(Boolean));
}

export function oauthPayloadDigest(salt: string, payload: Record<string, unknown>) {
  if (!/^[a-f0-9]{64}$/i.test(salt)) throw new Error("Privileged payload salt is invalid.");
  return createHash("sha256")
    .update(salt)
    .update("\0")
    .update(JSON.stringify(canonical(payload)))
    .digest("hex");
}

async function exchangeToken(fetchImpl: typeof fetch, url: string, values: Record<string, string>) {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(values).toString(),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > 256 * 1024) {
    throw new Error("OAuth token response is too large.");
  }
  if (!response.body) throw new Error("OAuth token response is empty.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > 256 * 1024) {
      await reader.cancel().catch(() => undefined);
      throw new Error("OAuth token response is too large.");
    }
    chunks.push(chunk.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (!response.ok) throw new Error("OAuth token endpoint rejected the exchange.");
  const value = JSON.parse(new TextDecoder().decode(bytes));
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("OAuth token response is invalid.");
  }
  return value as Record<string, unknown>;
}

function requiredToken(value: unknown) {
  if (typeof value !== "string" || !value || value.length > 128 * 1024) {
    throw new Error("OAuth token response is invalid.");
  }
  return value;
}

function boundedExpiresIn(value: unknown) {
  const seconds = Number(value);
  if (!Number.isInteger(seconds) || seconds < 60 || seconds > 365 * 24 * 60 * 60) {
    throw new Error("OAuth expiry is invalid.");
  }
  return seconds;
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, canonical(child)]),
  );
}

function flowFromRow(row: Record<string, unknown>): IntegrationOAuthFlowRecord {
  return {
    id: String(row.id),
    authorizationRequestId: String(row.authorization_request_id),
    requirementId: String(row.requirement_id),
    setupPlanId: String(row.setup_plan_id),
    hostId: String(row.host_id),
    state: String(row.state) as IntegrationOAuthFlowRecord["state"],
    authorizationUrl: String(row.authorization_url),
    redirectUri: String(row.redirect_uri),
    expiresAt: String(row.expires_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    completedAt: row.completed_at ? String(row.completed_at) : undefined,
    error: row.error ? String(row.error) : undefined,
  };
}
