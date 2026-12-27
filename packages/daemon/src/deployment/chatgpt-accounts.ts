import { randomUUID } from "node:crypto";
import type { ChatGptConnection } from "@agent-canvas/shared";
import type { ManagedCredentialBroker } from "../integrations/managed-credential-broker";
import { httpError } from "../http";
import { DeploymentStore } from "./store";
import {
  CHATGPT_RESOURCE,
  ChatGptOAuthError,
  createAuthorizationAttempt,
  credentialsFromResponse,
  exchangeChatGptToken,
  verifyChatGptIdToken,
  type AuthorizationAttempt,
  type ChatGptCredentials,
} from "./chatgpt-oauth";

type ConnectionRow = {
  id: string;
  owner_member_id: string;
  metadata_json: string;
  credential_ref: string;
};
/** Only the controller holds refresh credentials. Workers receive expiring access leases. */
export class ChatGptAccountsService {
  private attempts = new Map<string, AuthorizationAttempt>();
  private refreshes = new Map<string, Promise<ChatGptCredentials>>();
  private reconnects = new Map<string, Promise<ChatGptConnection>>();
  private replacements = new Map<string, ChatGptCredentials>();
  constructor(
    readonly store: DeploymentStore,
    readonly broker: ManagedCredentialBroker,
    readonly fetcher: typeof fetch = fetch,
  ) {}
  row(id: string) {
    const row = this.store.db.prepare("SELECT * FROM chatgpt_connections WHERE id = ?").get(id) as
      | ConnectionRow
      | undefined;
    if (!row) throw httpError(404, "ChatGPT account connection is unavailable.");
    return row;
  }
  list(memberId: string): ChatGptConnection[] {
    return this.store.db
      .prepare(
        "SELECT metadata_json FROM chatgpt_connections WHERE owner_member_id = ? ORDER BY id",
      )
      .all(memberId)
      .map((row) => JSON.parse((row as ConnectionRow).metadata_json));
  }
  owned(id: string, memberId: string) {
    const row = this.row(id);
    if (row.owner_member_id !== memberId)
      throw httpError(403, "Only the account owner can manage this connection.");
    return row;
  }
  private metadata(row: ConnectionRow): ChatGptConnection {
    return JSON.parse(row.metadata_json);
  }
  private save(row: ConnectionRow, metadata: ChatGptConnection) {
    this.store.db
      .prepare("UPDATE chatgpt_connections SET metadata_json = ? WHERE id = ?")
      .run(JSON.stringify(metadata), row.id);
  }
  private async credentials(row: ConnectionRow) {
    const fields = await this.broker.read(row.credential_ref);
    if (!fields.registration)
      throw httpError(503, "ChatGPT credentials are unavailable on the controller.");
    return JSON.parse(fields.registration) as ChatGptCredentials;
  }
  async begin(memberId: string, deviceId: string, redirectUri: string, connectionId?: string) {
    for (const [state, attempt] of this.attempts)
      if (attempt.expiresAt <= Date.now()) this.attempts.delete(state);
    if (this.attempts.size >= 100) throw httpError(429, "Too many pending sign-in attempts.");
    if (!this.broker.status().available)
      throw httpError(409, "Set up the controller credential store before connecting ChatGPT.");
    const existing = connectionId ? this.owned(connectionId, memberId) : undefined;
    if (existing && this.metadata(existing).state === "disconnecting")
      throw httpError(409, "This ChatGPT connection is being disconnected.");
    const credentials = existing ? await this.credentials(existing) : undefined;
    const result = createAuthorizationAttempt(
      {
        memberId,
        deviceId,
        redirectUri,
        hostId: credentials?.hostId ?? this.store.chatGptHostId(),
        connectionId,
        clientId: credentials?.clientId,
        subject: credentials?.subject,
      },
      credentials ? { idToken: credentials.idToken, email: credentials.email } : undefined,
    );
    this.attempts.set(result.attempt.state, result.attempt);
    return { authorizationUrl: result.authorizationUrl };
  }
  async finish(
    deviceId: string,
    callback: { state: string; code?: string; clientId?: string; error?: string },
  ) {
    const attempt = this.attempts.get(callback.state);
    if (!attempt || attempt.expiresAt <= Date.now() || attempt.deviceId !== deviceId)
      throw httpError(403, "This sign-in attempt expired or belongs to another device.");
    this.attempts.delete(callback.state);
    if (!attempt.connectionId) return this.finishAttempt(attempt, callback);
    const id = attempt.connectionId;
    if (this.metadata(this.owned(id, attempt.memberId)).state === "disconnecting")
      throw httpError(409, "This ChatGPT connection is being disconnected.");
    if (this.reconnects.has(id)) throw httpError(409, "This account is already reconnecting.");
    const promise = this.finishAttempt(attempt, callback);
    this.reconnects.set(id, promise);
    try {
      return await promise;
    } finally {
      this.reconnects.delete(id);
    }
  }
  private async finishAttempt(
    attempt: AuthorizationAttempt,
    callback: { code?: string; clientId?: string; error?: string },
  ): Promise<ChatGptConnection> {
    if (attempt.connectionId) {
      await this.refreshes.get(attempt.connectionId)?.catch(() => {});
      if (
        this.metadata(this.owned(attempt.connectionId, attempt.memberId)).state === "disconnecting"
      )
        throw httpError(409, "This ChatGPT connection is being disconnected.");
    }
    if (callback.error)
      throw httpError(400, "ChatGPT sign-in was cancelled. You can try again from Agent Canvas.");
    const clientId = callback.clientId ?? attempt.clientId;
    if (
      !callback.code ||
      !clientId ||
      clientId === "dynamic_agent_client" ||
      (attempt.clientId && clientId !== attempt.clientId)
    )
      throw httpError(400, "ChatGPT registration did not return the expected client identity.");
    const tokens = await exchangeChatGptToken(
      {
        grant_type: "authorization_code",
        client_id: clientId,
        code: callback.code,
        code_verifier: attempt.verifier,
        redirect_uri: attempt.redirectUri,
      },
      this.fetcher,
    );
    const claims = await verifyChatGptIdToken(
      tokens.id_token ?? "",
      clientId,
      attempt.nonce,
      this.fetcher,
    );
    if (attempt.subject && claims.sub !== attempt.subject)
      throw httpError(403, "The signed-in ChatGPT account differs from the selected account.");
    const credentials = credentialsFromResponse(tokens, {
      clientId,
      subject: claims.sub,
      email: claims.email_verified ? claims.email : undefined,
      hostId: attempt.hostId,
      idToken: tokens.id_token!,
    });
    const id = attempt.connectionId ?? randomUUID();
    const old = attempt.connectionId ? this.owned(id, attempt.memberId) : undefined;
    if (old && this.metadata(old).state === "disconnecting")
      throw httpError(409, "This ChatGPT connection is being disconnected.");
    const ref = old?.credential_ref ?? this.broker.allocateRef();
    await this.broker.put(ref, { registration: JSON.stringify(credentials) });
    if (old && this.metadata(this.row(id)).state === "disconnecting")
      throw httpError(409, "This ChatGPT connection is being disconnected.");
    this.replacements.delete(id);
    const metadata: ChatGptConnection = {
      id,
      ownerMemberId: attempt.memberId,
      label: credentials.email ?? "ChatGPT account",
      email: credentials.email,
      clientId,
      state: credentials.scopes.includes("chatgpt.tokens.use.direct")
        ? "connected"
        : "plan-disabled",
      expiresAt: new Date(credentials.expiresAt).toISOString(),
      isDefault: old ? this.metadata(old).isDefault : this.list(attempt.memberId).length === 0,
    };
    this.store.db
      .prepare("INSERT OR REPLACE INTO chatgpt_connections VALUES (?, ?, ?, ?)")
      .run(id, attempt.memberId, JSON.stringify(metadata), ref);
    return metadata;
  }
  select(memberId: string, selected?: string): string {
    const accounts = this.list(memberId);
    let account = selected
      ? this.metadata(this.owned(selected, memberId))
      : accounts.find((item) => item.isDefault);
    if (!selected && account?.state === "usage-limit" && this.rotateOnLimit(memberId))
      account = accounts.find((item) => item.state === "connected");
    if (!account || account.state !== "connected")
      throw httpError(
        409,
        "Connect a ChatGPT account with plan use enabled before starting Codex.",
      );
    return account.id;
  }
  rotateOnLimit(memberId: string) {
    const row = this.store.db
      .prepare("SELECT value FROM deployment_state WHERE key = ?")
      .get(`chatgpt-rotation:${memberId}`) as { value: string } | undefined;
    return row?.value === "true";
  }
  setRotation(memberId: string, enabled: boolean) {
    this.store.db
      .prepare("INSERT OR REPLACE INTO deployment_state VALUES (?, ?)")
      .run(`chatgpt-rotation:${memberId}`, String(enabled));
  }
  markUsageLimit(sessionId: string) {
    const id = this.store.accountForSession(sessionId);
    if (!id) return;
    const row = this.row(id);
    if (this.metadata(row).state === "disconnecting") return;
    this.save(row, { ...this.metadata(row), state: "usage-limit" });
  }
  setDefault(memberId: string, id: string) {
    this.owned(id, memberId);
    for (const account of this.list(memberId))
      this.save(this.row(account.id), { ...account, isDefault: account.id === id });
  }
  retryUsage(memberId: string, id: string) {
    const row = this.owned(id, memberId),
      current = this.metadata(row);
    if (current.state !== "usage-limit")
      throw httpError(409, "This account is not waiting on a usage limit.");
    this.save(row, { ...current, state: "connected" });
  }
  async disconnect(
    memberId: string,
    id: string,
    stopRuntimes: () => Promise<void> = async () => {},
  ) {
    const row = this.owned(id, memberId);
    this.save(row, { ...this.metadata(row), state: "disconnecting" });
    for (const [state, attempt] of this.attempts)
      if (attempt.connectionId === id) this.attempts.delete(state);
    let pendingWorkerStops = false;
    try {
      await stopRuntimes();
    } catch {
      pendingWorkerStops = true;
    }
    // Serialize with renewal, so a disconnect cannot be overwritten by an in-flight refresh.
    await this.refreshes.get(id)?.catch(() => {});
    await this.reconnects.get(id)?.catch(() => {});
    const registration = await this.credentials(row);
    const response = await this.fetcher("https://auth.openai.com/api/accounts/oauth/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: registration.clientId,
        token: registration.refreshToken,
        token_type_hint: "refresh_token",
      }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok)
      throw httpError(503, "ChatGPT could not revoke this connection. Try disconnecting again.");
    await this.broker.delete(row.credential_ref);
    this.store.db.prepare("DELETE FROM chatgpt_connections WHERE id = ?").run(id);
    this.replacements.delete(id);
    return {
      warning: pendingWorkerStops
        ? "The account was revoked. An unreachable worker may finish its current turn until its access token expires."
        : undefined,
    };
  }
  async access(id: string): Promise<ChatGptCredentials> {
    if (this.metadata(this.row(id)).state === "disconnecting")
      throw httpError(409, "This ChatGPT connection is being disconnected.");
    await this.reconnects.get(id);
    if (this.metadata(this.row(id)).state === "disconnecting")
      throw httpError(409, "This ChatGPT connection is being disconnected.");
    const running = this.refreshes.get(id);
    if (running) {
      const credentials = await running;
      if (this.metadata(this.row(id)).state === "disconnecting")
        throw httpError(409, "This ChatGPT connection is being disconnected.");
      return credentials;
    }
    const promise = this.renew(id);
    this.refreshes.set(id, promise);
    try {
      const credentials = await promise;
      if (this.metadata(this.row(id)).state === "disconnecting")
        throw httpError(409, "This ChatGPT connection is being disconnected.");
      return credentials;
    } finally {
      this.refreshes.delete(id);
    }
  }
  private async renew(id: string) {
    const row = this.row(id),
      metadata = this.metadata(row);
    const pending = this.replacements.get(id);
    if (pending) {
      await this.persistReplacement(row, pending);
      return pending;
    }
    if (["needs-sign-in", "plan-disabled", "disconnecting"].includes(metadata.state))
      throw httpError(409, "This ChatGPT account needs to be connected again.");
    let credentials = await this.credentials(row);
    if (!credentials.scopes.includes("chatgpt.tokens.use.direct"))
      throw httpError(403, "ChatGPT plan use is not enabled.");
    if (credentials.expiresAt > Date.now() + 60_000) return credentials;
    if (Date.now() < credentials.earliestRefreshAt) {
      if (credentials.expiresAt > Date.now()) return credentials;
      throw httpError(503, "ChatGPT renewal is not eligible yet. Try again shortly.");
    }
    const holder = randomUUID();
    this.store.db
      .prepare(
        "INSERT INTO chatgpt_refresh_leases VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at WHERE chatgpt_refresh_leases.expires_at < ?",
      )
      .run(id, holder, Date.now() + 120_000, Date.now());
    const lease = this.store.db
      .prepare("SELECT holder FROM chatgpt_refresh_leases WHERE id = ?")
      .get(id) as { holder: string };
    if (lease.holder !== holder)
      throw httpError(503, "This ChatGPT connection is being renewed. Try again shortly.");
    try {
      // Another controller process may have completed renewal while this
      // request was acquiring the durable lease. Read the current token again.
      credentials = await this.credentials(this.row(id));
      if (this.metadata(this.row(id)).state === "disconnecting")
        throw httpError(409, "This ChatGPT connection is being disconnected.");
      if (credentials.expiresAt > Date.now() + 60_000) return credentials;
      if (Date.now() < credentials.earliestRefreshAt)
        throw httpError(503, "ChatGPT renewal is not eligible yet.");
      const body = await exchangeChatGptToken(
        {
          grant_type: "refresh_token",
          client_id: credentials.clientId,
          refresh_token: credentials.refreshToken,
          ext_agent_host_id: credentials.hostId,
        },
        this.fetcher,
      );
      if (body.id_token) {
        const claims = await verifyChatGptIdToken(
          body.id_token,
          credentials.clientId,
          undefined,
          this.fetcher,
        );
        if (claims.sub !== credentials.subject)
          throw httpError(403, "ChatGPT account identity changed during renewal.");
      }
      const replacement = credentialsFromResponse(body, credentials);
      // Retain the replacement in memory if vault persistence fails; never retry the consumed refresh token.
      this.replacements.set(id, replacement);
      try {
        await this.persistReplacement(row, replacement);
      } catch (error) {
        this.markNeedsSignIn(id);
        throw error;
      }
      return replacement;
    } catch (error) {
      if (
        error instanceof ChatGptOAuthError &&
        ["invalid_grant", "invalid_token", "user_not_eligible"].includes(error.code)
      )
        this.markNeedsSignIn(id);
      throw error;
    } finally {
      this.store.db
        .prepare("DELETE FROM chatgpt_refresh_leases WHERE id = ? AND holder = ?")
        .run(id, holder);
    }
  }
  private markNeedsSignIn(id: string) {
    const row = this.row(id),
      latest = this.metadata(row);
    if (latest.state !== "disconnecting") this.save(row, { ...latest, state: "needs-sign-in" });
  }
  private async persistReplacement(row: ConnectionRow, credentials: ChatGptCredentials) {
    await this.broker.put(row.credential_ref, { registration: JSON.stringify(credentials) });
    const latest = this.metadata(this.row(row.id));
    this.save(row, {
      ...latest,
      state: ["disconnecting", "usage-limit"].includes(latest.state)
        ? latest.state
        : credentials.scopes.includes("chatgpt.tokens.use.direct")
          ? "connected"
          : "plan-disabled",
      expiresAt: new Date(credentials.expiresAt).toISOString(),
    });
    this.replacements.delete(row.id);
  }
  async models(memberId: string, id?: string) {
    return this.modelsForConnection(this.select(memberId, id));
  }
  async modelsForConnection(id: string) {
    const credentials = await this.access(id);
    const response = await this.fetcher(`${CHATGPT_RESOURCE}/models`, {
      headers: { authorization: `Bearer ${credentials.accessToken}` },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok)
      throw httpError(
        response.status === 429 ? 429 : 503,
        "ChatGPT plan models are temporarily unavailable.",
      );
    const result = (await response.json()) as {
      models: { slug: string; display_name: string; visibility: string }[];
    };
    return result.models
      .filter((item) => item.visibility === "list")
      .map((item) => ({ id: item.slug, name: item.display_name }));
  }
}
