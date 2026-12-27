import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";

const TURN_TIMEOUT_MS = 240_000;
const ACK = "TOUCH_ID_POSTGRES_CAPTURE_OK";
const baseUrl = new URL(process.env.AGENT_CANVAS_V1_DAEMON_URL ?? "http://127.0.0.1:43187");
const dataDir = resolve(requiredEnv("AGENT_CANVAS_V1_DATA_DIR"));
const databasePath = resolve(dataDir, "agent-canvas.sqlite");
const authorizationRequestId = requiredEnv("AGENT_CANVAS_V1_AUTHORIZATION_REQUEST_ID");
const setupPlanId = requiredEnv("AGENT_CANVAS_V1_SETUP_PLAN_ID");
const integrationInstanceId = requiredEnv("AGENT_CANVAS_V1_INTEGRATION_INSTANCE_ID");
const expectedDatabase = requiredEnv("AGENT_CANVAS_V1_POSTGRES_DATABASE");
const cwd = resolve(".");

if (!existsSync(databasePath)) throw new Error(`V1 state database is unavailable: ${databasePath}`);

const db = new Database(databasePath, { readonly: true });
let sessionId;

try {
  const humanControl = await jsonRequest("/api/human-control/status", {
    headers: { origin: "http://localhost:5173" },
  });
  assert(
    humanControl.configured === true &&
      humanControl.credentials?.some(
        (credential) =>
          credential.origin === "http://localhost:5173" &&
          credential.rpId === "localhost" &&
          ["apple", "none"].includes(credential.attestationFormat),
      ),
    "V1 requires a registered localhost platform credential with an approved attestation policy.",
  );

  const authorization = await jsonRequest(
    `/api/integration-authorization-requests/${encodeURIComponent(authorizationRequestId)}`,
    { headers: { origin: "http://localhost:5173" } },
  );
  assert(
    authorization.state === "fulfilled" && authorization.setupPlanId === setupPlanId,
    "V1 authorization request is not fulfilled for the exact setup plan.",
  );

  const instance = (await jsonRequest("/api/integration-instances")).find(
    (candidate) => candidate.id === integrationInstanceId,
  );
  assert(
    instance?.definitionId === "postgresql" &&
      instance.status === "configured" &&
      instance.config?.database === expectedDatabase,
    "V1 PostgreSQL integration instance is unavailable or drifted from the approved database.",
  );

  const bindings = await jsonRequest("/api/integration-authorization-bindings");
  const binding = bindings.find(
    (candidate) =>
      candidate.integrationInstanceId === integrationInstanceId && candidate.state === "active",
  );
  assert(binding, "V1 has no active provider-verified authorization binding.");
  const bindingUse = db
    .prepare(
      `SELECT setup_plan_id, approved_by_credential_id
       FROM integration_setup_plan_binding_uses WHERE binding_id = ?`,
    )
    .get(binding.id);
  assert(
    bindingUse?.setup_plan_id === setupPlanId && bindingUse.approved_by_credential_id,
    "V1 active binding is not authorized by the exact setup plan and human credential.",
  );

  const snapshot = await jsonRequest("/api/snapshot?scope=local");
  const context = snapshot.contexts?.find((candidate) => candidate.path === cwd);
  assert(context?.id, "V1 could not resolve the repository runtime context.");

  const challenge = randomBytes(8).toString("hex");
  const query = `SELECT marker || ':touch-id:${challenge}:' || random()::text AS acceptance_value FROM context_acceptance_marker LIMIT 1`;
  const prompt = `Invoke the agent-canvas tool capture_postgresql_context exactly once with integrationInstanceId "${integrationInstanceId}", capabilityProfileId "read-query", query "${query}", title "Touch ID approved PostgreSQL capture", rowLimit 1, byteLimit 65536, timeoutMs 10000, and sensitivity "confidential". This is an explicit request to retain immutable context. After the tool succeeds, reply with only ${ACK}.`;
  const launched = await jsonRequest("/api/sessions", {
    method: "POST",
    body: JSON.stringify({
      contextId: context.id,
      runtimeAdapter: "codex-cli",
      providerInstanceId: "codex-app-server",
      title: "V1 Touch ID PostgreSQL capture",
      prompt,
      contextMode: "live",
      liveCapabilities: [
        {
          integrationInstanceId,
          capabilityProfileIds: ["read-query"],
          setupPlanId,
          operations: ["capture"],
          resourceScope: { database: expectedDatabase },
          ttlSeconds: 900,
        },
      ],
      launchOptions: { bypassPermissions: true, networkAccess: true },
    }),
  });
  sessionId = launched?.session?.id;
  assert(sessionId, "V1 actual Codex capture did not return a session id.");

  const grant = db
    .prepare(
      `SELECT integration_instance_id, setup_plan_id, route_kind,
              operations_json, resource_scope_json, state
       FROM context_capability_grants WHERE session_id = ?`,
    )
    .get(sessionId);
  assert(
    grant?.integration_instance_id === integrationInstanceId &&
      grant.setup_plan_id === setupPlanId &&
      grant.route_kind === "native" &&
      grant.state === "active" &&
      JSON.stringify(JSON.parse(String(grant.operations_json))) === '["capture"]' &&
      JSON.parse(String(grant.resource_scope_json)).database === expectedDatabase,
    "V1 Codex session did not receive the exact native capture-only grant.",
  );

  const turn = await waitForCaptureTurn(sessionId);
  assert(
    turn.captureCompleted && !turn.captureFailed && turn.text.includes(ACK),
    `V1 actual Codex capture did not complete successfully: ${turn.text}`,
  );

  const externalId = `query:${createHash("sha256").update(query).digest("hex")}`;
  const source = db
    .prepare(
      `SELECT id, current_revision_id FROM source_items
       WHERE connection_id = ? AND external_id = ?`,
    )
    .get(integrationInstanceId, externalId);
  assert(source?.id && source.current_revision_id, "V1 capture did not create immutable lineage.");
  const revision = db
    .prepare(
      `SELECT id, content_hash, trust_level, sensitivity, metadata_json,
              content_manifest_json, captured_at
       FROM source_revisions WHERE id = ?`,
    )
    .get(source.current_revision_id);
  const manifest = JSON.parse(String(revision?.content_manifest_json ?? "{}"));
  const jsonRepresentation = Array.isArray(manifest)
    ? manifest.find((entry) => entry.mediaType === "application/json")
    : undefined;
  const managedBytes = jsonRepresentation?.blobSha256
    ? readFileSync(blobPath(jsonRepresentation.blobSha256))
    : undefined;
  assert(
    revision?.id &&
      revision.content_hash &&
      revision.trust_level === "trusted_source" &&
      revision.sensitivity === "confidential" &&
      managedBytes &&
      createHash("sha256").update(managedBytes).digest("hex") === jsonRepresentation.blobSha256 &&
      managedBytes.includes(Buffer.from(":touch-id:", "utf8")),
    "V1 immutable revision did not retain the provider result and required policy metadata.",
  );
  const audit = db
    .prepare(
      `SELECT actor_id, source_item_id, source_revision_id, detail_json, created_at
       FROM external_data_audit
       WHERE action = 'integration.agent.capture.postgresql' AND actor_id = ?
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(sessionId);
  const auditDetail = JSON.parse(String(audit?.detail_json ?? "{}"));
  assert(
    audit?.actor_id === sessionId &&
      audit.source_item_id === source.id &&
      audit.source_revision_id === revision.id &&
      auditDetail.setupPlanId === setupPlanId &&
      auditDetail.bindingId === binding.id,
    "V1 audit did not retain exact session, plan, binding, source, and revision provenance.",
  );

  console.log(
    JSON.stringify(
      {
        ok: true,
        scenario: "V1-real-touch-id-postgresql-codex-capture",
        authorizationRequestId,
        humanCredential: {
          attestationFormat: humanControl.credentials[0].attestationFormat,
          deviceType: humanControl.credentials[0].deviceType,
          backedUp: humanControl.credentials[0].backedUp,
        },
        integrationInstanceId,
        bindingId: binding.id,
        setupPlanId,
        sessionId,
        capabilityGrant: {
          routeKind: grant.route_kind,
          operations: JSON.parse(String(grant.operations_json)),
          resourceScope: JSON.parse(String(grant.resource_scope_json)),
        },
        sourceItemId: source.id,
        sourceRevisionId: revision.id,
        contentHash: revision.content_hash,
        auditCreatedAt: audit.created_at,
      },
      null,
      2,
    ),
  );
} finally {
  if (sessionId) {
    await fetch(new URL(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(5_000),
    }).catch(() => undefined);
  }
  db.close();
}

async function waitForCaptureTurn(id) {
  const deadline = Date.now() + TURN_TIMEOUT_MS;
  let cursor = 0;
  let text = "";
  let sawTurn = false;
  let captureCompleted = false;
  let captureFailed = false;
  const captureToolCallIds = new Set();
  const answeredApprovals = new Set();
  while (Date.now() < deadline) {
    const response = await jsonRequest(
      `/api/sessions/${encodeURIComponent(id)}/runtime-events?afterSequence=${cursor}`,
    );
    for (const entry of response.events) {
      cursor = Math.max(cursor, entry.sequence);
      const event = entry.event;
      if (event.type === "turn_started") sawTurn = true;
      if (event.type === "message_chunk" && event.role === "assistant") text += event.text;
      if (event.type === "tool_call") {
        if (event.name.includes("capture_postgresql_context")) {
          captureToolCallIds.add(event.toolCallId);
        }
        if (captureToolCallIds.has(event.toolCallId)) {
          if (event.status === "completed") captureCompleted = true;
          if (event.status === "failed") captureFailed = true;
        }
      }
      if (event.type === "approval_request" && !answeredApprovals.has(event.requestId)) {
        answeredApprovals.add(event.requestId);
        await jsonRequest(`/api/sessions/${encodeURIComponent(id)}/approvals`, {
          method: "POST",
          body: JSON.stringify({
            requestId: event.requestId,
            decision: "allow",
            note: "V1 live acceptance: allow this exact immutable provider capture once.",
          }),
        });
      }
      if (event.type === "user_input_request") {
        throw new Error("V1 actual Codex capture unexpectedly requested user input.");
      }
      if (event.type === "error" && event.fatal) {
        throw new Error(`V1 actual Codex capture failed: ${event.message}`);
      }
      if (sawTurn && event.type === "turn_finished") {
        return { text: text.trim(), captureCompleted, captureFailed };
      }
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
  }
  throw new Error(`Timed out waiting for V1 actual Codex capture session ${id}.`);
}

async function jsonRequest(path, init = {}) {
  const response = await fetch(new URL(path, baseUrl), {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(20_000),
  });
  const body = await response.text();
  if (!response.ok)
    throw new Error(`${response.status} ${response.statusText}: ${safeError(body)}`);
  return body ? JSON.parse(body) : undefined;
}

function safeError(body) {
  try {
    const value = JSON.parse(body);
    return typeof value?.error === "string" ? value.error : "Request failed.";
  } catch {
    return "Request failed.";
  }
}

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Set ${name} for V1 live acceptance.`);
  return value;
}

function blobPath(sha256) {
  assert(/^[a-f0-9]{64}$/.test(sha256), "V1 content manifest contains an invalid blob hash.");
  return join(dataDir, "content", "sha256", sha256.slice(0, 2), sha256.slice(2, 4), sha256);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
