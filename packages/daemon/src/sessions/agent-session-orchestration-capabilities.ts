import type { DbClient } from "../db/worker/db-client";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type {
  AgentSessionOrchestrationCapabilityRecord,
  AgentSessionOrchestrationOperation,
  SessionRecord,
} from "@agent-canvas/shared";
import { AGENT_SESSION_ORCHESTRATION_OPERATIONS } from "@agent-canvas/shared";

type Statement = {
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};
type CapabilityDatabase = { prepare(sql: string): Statement };

const DEFAULT_OPERATIONS = [
  "work.read",
  "work.start",
  "work.continue",
  "work.rerun",
  "work.reproduce",
  "work.output",
  "source.discover",
  "source.capture",
  "source.request_write",
  "workflow.read",
  "workflow.create",
  "workflow.mutate",
  "automation.read",
  "automation.create",
  "automation.mutate",
  "automation.report",
  // Generic Herald source management is part of the normal Agent Canvas MCP
  // surface. Keep the sample/evaluation operation opt-in because it is a
  // separate capability from credential-free source administration.
  "generic_webhook.read",
  "generic_webhook.write",
] as const satisfies readonly AgentSessionOrchestrationOperation[];

const allowedSessionStates = new Set([
  "created",
  "queued",
  "starting",
  "running",
  "needs_attention",
]);
const MAX_CAPABILITY_TTL_MS = 8 * 60 * 60 * 1_000;

export function issueAgentSessionOrchestrationCapability(
  { db, hostId, now }: { db: CapabilityDatabase; hostId: string; now: () => string },
  session: SessionRecord,
  options: {
    operations?: AgentSessionOrchestrationOperation[];
    ttlSeconds?: number;
  } = {},
) {
  if (session.hostId !== hostId) {
    throw new Error("Agent-session orchestration authority must be issued on its runtime host.");
  }
  const operations = unique(options.operations ?? [...DEFAULT_OPERATIONS]);
  if (
    !operations.length ||
    operations.some((operation) => !AGENT_SESSION_ORCHESTRATION_OPERATIONS.includes(operation))
  ) {
    throw new Error("Unknown agent-session orchestration operation.");
  }
  const ttlSeconds = Math.max(
    60,
    Math.min(8 * 60 * 60, Math.floor(options.ttlSeconds ?? 8 * 60 * 60)),
  );
  const createdAt = now();
  const record: AgentSessionOrchestrationCapabilityRecord = {
    id: randomUUID(),
    sessionId: session.id,
    hostId,
    operations,
    state: "active",
    expiresAt: new Date(Date.parse(createdAt) + ttlSeconds * 1_000).toISOString(),
    createdAt,
  };
  const token = randomBytes(32).toString("base64url");
  db.prepare(
    `INSERT INTO agent_session_orchestration_capabilities (
         id, token_digest, session_id, host_id, operations_json, state,
         expires_at, idle_ttl_seconds, created_at
       ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
  ).run(
    record.id,
    tokenDigest(token),
    record.sessionId,
    record.hostId,
    JSON.stringify(record.operations),
    record.expiresAt,
    ttlSeconds,
    record.createdAt,
  );
  return { capability: record, token };
}

export function createAgentSessionOrchestrationCapabilities({
  db,
  client,
  hostId,
  now,
}: {
  db: CapabilityDatabase;
  /** Credential lifecycle writes go here; issue/authenticate reads stay on `db`. */
  client: DbClient;
  hostId: string;
  now: () => string;
}) {
  const issue = (
    session: SessionRecord,
    options?: Parameters<typeof issueAgentSessionOrchestrationCapability>[2],
  ) => issueAgentSessionOrchestrationCapability({ db, hostId, now }, session, options);

  function authorize(token: string | undefined, operation: AgentSessionOrchestrationOperation) {
    const authenticated = authenticate(token);
    if (!authenticated.operations.includes(operation)) {
      throw new Error("Agent-session orchestration operation is not granted.");
    }
    const timestamp = now();
    const expiresAt = new Date(
      Date.parse(timestamp) + authenticated.idleTtlSeconds * 1_000,
    ).toISOString();
    db.prepare(
      `UPDATE agent_session_orchestration_capabilities
       SET last_used_at = ?, expires_at = ?
       WHERE id = ? AND state = 'active'`,
    ).run(timestamp, expiresAt, authenticated.capabilityId);
    return {
      capabilityId: authenticated.capabilityId,
      sessionId: authenticated.sessionId,
      hostId,
      operation,
    };
  }

  function authenticate(token: string | undefined) {
    if (!token || token.length > 256)
      throw new Error("A valid agent-session capability is required.");
    const row = db
      .prepare(
        `SELECT capability.*, session.status AS session_status, session.host_id AS session_host_id
         FROM agent_session_orchestration_capabilities capability
         JOIN sessions session ON session.id = capability.session_id
         WHERE capability.token_digest = ?`,
      )
      .get(tokenDigest(token)) as Record<string, unknown> | undefined;
    if (
      !row ||
      row.state !== "active" ||
      row.host_id !== hostId ||
      row.session_host_id !== hostId ||
      !allowedSessionStates.has(String(row.session_status))
    ) {
      throw new Error("Agent-session orchestration capability is unavailable or revoked.");
    }
    const timestamp = now();
    const currentTime = Date.parse(timestamp);
    const expiresAt = Date.parse(String(row.expires_at));
    if (!Number.isFinite(currentTime)) {
      throw new Error("Agent-session orchestration clock is unavailable.");
    }
    if (
      !Number.isFinite(expiresAt) ||
      expiresAt <= currentTime ||
      expiresAt - currentTime > MAX_CAPABILITY_TTL_MS
    ) {
      db.prepare(
        `UPDATE agent_session_orchestration_capabilities
         SET state = 'expired', revoked_at = ?
         WHERE id = ? AND state = 'active'`,
      ).run(timestamp, row.id);
      throw new Error("Agent-session orchestration capability has expired or is malformed.");
    }
    const idleTtlSeconds = Number(row.idle_ttl_seconds);
    if (
      !Number.isInteger(idleTtlSeconds) ||
      idleTtlSeconds < 60 ||
      idleTtlSeconds > MAX_CAPABILITY_TTL_MS / 1_000
    ) {
      throw new Error("Agent-session orchestration capability is malformed.");
    }
    let operations: unknown;
    try {
      operations = JSON.parse(String(row.operations_json));
    } catch {
      throw new Error("Agent-session orchestration capability is malformed.");
    }
    if (
      !Array.isArray(operations) ||
      operations.length === 0 ||
      new Set(operations).size !== operations.length ||
      operations.some(
        (operation) =>
          typeof operation !== "string" ||
          !AGENT_SESSION_ORCHESTRATION_OPERATIONS.includes(
            operation as AgentSessionOrchestrationOperation,
          ),
      )
    ) {
      throw new Error("Agent-session orchestration capability is malformed.");
    }
    return {
      capabilityId: String(row.id),
      sessionId: String(row.session_id),
      hostId,
      operations: operations as AgentSessionOrchestrationOperation[],
      idleTtlSeconds,
    };
  }

  /**
   * Provider activity proves that the owning agent process is still alive.
   * Slide only this daemon-owned orchestration credential; third-party context
   * capability grants deliberately keep their independently approved expiry.
   */
  async function touchSession(sessionId: string) {
    await client.call("touch_orchestration_capability", {
      sessionId,
      hostId,
      timestamp: now(),
    });
  }

  async function revokeSession(sessionId: string) {
    await client.call("revoke_orchestration_capability", { sessionId, timestamp: now() });
  }

  return { issue, authenticate, authorize, touchSession, revokeSession };
}

export function tokenDigest(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function unique<T>(values: T[]) {
  return [...new Set(values)];
}
