import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";

const TURN_TIMEOUT_MS = 240_000;
const ACK = "TOUCH_ID_BETTER_STACK_CAPTURE_OK";
const baseUrl = new URL(process.env.AGENT_CANVAS_V9_DAEMON_URL ?? "http://127.0.0.1:43187");
const dataDir = resolve(requiredEnv("AGENT_CANVAS_V9_DATA_DIR"));
const databasePath = resolve(dataDir, "agent-canvas.sqlite");
const authorizationRequestId = requiredEnv("AGENT_CANVAS_V9_AUTHORIZATION_REQUEST_ID");
const setupPlanId = requiredEnv("AGENT_CANVAS_V9_SETUP_PLAN_ID");
const integrationInstanceId = requiredEnv("AGENT_CANVAS_V9_INTEGRATION_INSTANCE_ID");
const expectedTeamName = requiredEnv("AGENT_CANVAS_V9_BETTER_STACK_TEAM_NAME");
const cwd = resolve(".");

if (!existsSync(databasePath)) throw new Error(`V9 state database is unavailable: ${databasePath}`);

const db = new Database(databasePath, { readonly: true });
let sessionId;

try {
  const humanControl = await jsonRequest("/api/human-control/status", {
    headers: { origin: "http://localhost:5173" },
  });
  assert(humanControl.configured === true, "V9 requires registered human control.");

  const authorization = await jsonRequest(
    `/api/integration-authorization-requests/${encodeURIComponent(authorizationRequestId)}`,
    { headers: { origin: "http://localhost:5173" } },
  );
  assert(
    authorization.state === "fulfilled" && authorization.setupPlanId === setupPlanId,
    "V9 authorization request is not fulfilled for the exact setup plan.",
  );

  const setupPlan = await jsonRequest(
    `/api/integration-setup-plans/${encodeURIComponent(setupPlanId)}`,
  );
  assert(
    setupPlan.definitionId === "better-stack" &&
      setupPlan.routeId === "mcp-better-stack-uptime" &&
      setupPlan.routeKind === "mcp" &&
      setupPlan.capabilityProfileIds?.length === 1 &&
      setupPlan.capabilityProfileIds[0] === "read-uptime" &&
      setupPlan.authorizationProfileIds?.length === 1 &&
      setupPlan.authorizationProfileIds[0] === "team-uptime-token" &&
      setupPlan.runtimeAdapters?.includes("codex") &&
      setupPlan.config?.teamName === expectedTeamName &&
      setupPlan.config?.uptimeApiBaseUrl === "https://uptime.betterstack.com" &&
      setupPlan.routeInventory?.sha256,
    "V9 setup plan is not the exact reviewed team-scoped Better Stack MCP route.",
  );

  const instance = (await jsonRequest("/api/integration-instances")).find(
    (candidate) => candidate.id === integrationInstanceId,
  );
  assert(
    instance?.definitionId === "better-stack" &&
      instance.status === "configured" &&
      instance.config?.teamName === expectedTeamName &&
      instance.config?.uptimeApiBaseUrl === "https://uptime.betterstack.com",
    "V9 Better Stack instance is unavailable or drifted from the approved team.",
  );

  const providerVerification = await jsonRequest(
    `/api/integration-instances/${encodeURIComponent(integrationInstanceId)}/verify`,
    { method: "POST", body: "{}" },
  );
  assert(
    providerVerification.status === "active" &&
      providerVerification.routeId === "mcp-better-stack-uptime" &&
      providerVerification.routeKind === "mcp",
    "V9 actual Better Stack provider verification did not activate the MCP route.",
  );

  const bindings = await jsonRequest("/api/integration-authorization-bindings");
  const binding = bindings.find(
    (candidate) =>
      candidate.integrationInstanceId === integrationInstanceId &&
      candidate.authorizationProfileId === "team-uptime-token" &&
      candidate.state === "active",
  );
  assert(binding, "V9 has no active provider-verified team Uptime binding.");
  const bindingUse = db
    .prepare(
      `SELECT setup_plan_id, approved_by_credential_id
       FROM integration_setup_plan_binding_uses
       WHERE binding_id = ? AND authorization_profile_id = 'team-uptime-token'`,
    )
    .get(binding.id);
  const approvingCredential = humanControl.credentials?.find(
    (credential) => credential.id === bindingUse?.approved_by_credential_id,
  );
  assert(
    bindingUse?.setup_plan_id === setupPlanId &&
      approvingCredential?.origin === "http://localhost:5173" &&
      approvingCredential?.rpId === "localhost" &&
      ["apple", "none"].includes(approvingCredential?.attestationFormat),
    "V9 binding is not tied to the exact setup plan and an approved localhost platform credential.",
  );

  const snapshot = await jsonRequest("/api/snapshot?scope=local");
  const context = snapshot.contexts?.find((candidate) => candidate.path === cwd);
  assert(context?.id, "V9 could not resolve the repository runtime context.");

  const launched = await jsonRequest("/api/sessions", {
    method: "POST",
    body: JSON.stringify({
      contextId: context.id,
      runtimeAdapter: "codex-cli",
      providerInstanceId: "codex-app-server",
      title: "V9 Touch ID Better Stack capture",
      prompt: `Invoke the available Better Stack MCP tool capture_better_stack_uptime exactly once with resource "monitors", page 1, title "Touch ID approved Better Stack monitor inventory", and sensitivity "confidential". This is an explicit request to retain one sanitized immutable team-scoped page. After the tool succeeds, reply with only ${ACK}.`,
      contextMode: "live",
      liveCapabilities: [
        {
          integrationInstanceId,
          capabilityProfileIds: ["read-uptime"],
          setupPlanId,
          operations: ["capture"],
          resourceScope: { team: expectedTeamName },
          ttlSeconds: 900,
        },
      ],
      launchOptions: { bypassPermissions: true, networkAccess: true },
    }),
  });
  sessionId = launched?.session?.id;
  assert(sessionId, "V9 actual Codex capture did not return a session id.");
  const acceptedSessionId = sessionId;

  const grant = db
    .prepare(
      `SELECT id, integration_instance_id, setup_plan_id, route_kind,
              operations_json, resource_scope_json, state
       FROM context_capability_grants WHERE session_id = ?`,
    )
    .get(sessionId);
  assert(
    grant?.integration_instance_id === integrationInstanceId &&
      grant.setup_plan_id === setupPlanId &&
      grant.route_kind === "mcp" &&
      grant.state === "active" &&
      JSON.stringify(JSON.parse(String(grant.operations_json))) === '["capture"]' &&
      JSON.stringify(JSON.parse(String(grant.resource_scope_json))) ===
        JSON.stringify({ team: expectedTeamName }),
    "V9 Codex session did not receive the exact MCP capture-only grant.",
  );

  const turn = await waitForCaptureTurn(sessionId);
  assert(
    turn.captureCompleted && !turn.captureFailed && turn.text.includes(ACK),
    `V9 actual Codex capture did not complete successfully: ${turn.text}`,
  );

  const fingerprint = createHash("sha256")
    .update(JSON.stringify({ teamName: expectedTeamName, page: 1 }))
    .digest("hex");
  const source = db
    .prepare(
      `SELECT id, current_revision_id FROM source_items
       WHERE connection_id = ? AND external_id = ? AND deleted_at IS NULL`,
    )
    .get(integrationInstanceId, `uptime:monitors:${fingerprint}`);
  assert(source?.id && source.current_revision_id, "V9 capture did not create immutable lineage.");
  const revision = db
    .prepare(
      `SELECT id, content_hash, trust_level, sensitivity, metadata_json,
              content_manifest_json, captured_at
       FROM source_revisions WHERE id = ?`,
    )
    .get(source.current_revision_id);
  const metadata = JSON.parse(String(revision?.metadata_json ?? "{}"));
  const manifest = JSON.parse(String(revision?.content_manifest_json ?? "[]"));
  const jsonRepresentation = Array.isArray(manifest)
    ? manifest.find((entry) => entry.mediaType === "application/json")
    : undefined;
  const managedBytes = jsonRepresentation?.blobSha256
    ? readFileSync(blobPath(jsonRepresentation.blobSha256))
    : undefined;
  const providerSnapshot = managedBytes ? JSON.parse(managedBytes.toString("utf8")) : undefined;
  assert(
    revision?.id &&
      revision.content_hash &&
      revision.trust_level === "untrusted_external" &&
      revision.sensitivity === "confidential" &&
      metadata.provider === "better-stack" &&
      metadata.capability === "uptime" &&
      metadata.teamName === expectedTeamName &&
      metadata.resource === "monitors" &&
      Array.isArray(metadata.excludedSensitiveFields) &&
      [
        "request_headers",
        "request_body",
        "environment_variables",
        "required_keyword",
        "url_query",
      ].every((field) => metadata.excludedSensitiveFields.includes(field)) &&
      managedBytes &&
      createHash("sha256").update(managedBytes).digest("hex") === jsonRepresentation.blobSha256 &&
      providerSnapshot?.provider === "better-stack" &&
      providerSnapshot?.teamName === expectedTeamName &&
      providerSnapshot?.resource === "monitors" &&
      Array.isArray(providerSnapshot?.items) &&
      providerSnapshot.items.every(
        (item) =>
          item?.type === "monitor" &&
          item?.attributes?.team_name === expectedTeamName &&
          hasSanitizedUrl(item.attributes.url),
      ) &&
      !containsForbiddenProviderField(providerSnapshot),
    "V9 immutable revision did not retain a sanitized team-scoped provider result.",
  );

  const audit = db
    .prepare(
      `SELECT actor_id, source_item_id, source_revision_id, detail_json, created_at
       FROM external_data_audit
       WHERE action = 'integration.mcp.capture' AND actor_id = ?
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(sessionId);
  const auditDetail = JSON.parse(String(audit?.detail_json ?? "{}"));
  assert(
    audit?.actor_id === sessionId &&
      audit.source_item_id === source.id &&
      audit.source_revision_id === revision.id &&
      auditDetail.setupPlanId === setupPlanId &&
      auditDetail.bindingId === binding.id &&
      auditDetail.grantId === grant.id &&
      auditDetail.captureKind === "better-stack-uptime",
    "V9 audit did not retain exact session, plan, binding, grant, source, and revision provenance.",
  );

  await stopSession(sessionId);
  sessionId = undefined;
  const stoppedGrant = db
    .prepare("SELECT state, revoked_at FROM context_capability_grants WHERE id = ?")
    .get(grant.id);
  assert(
    stoppedGrant?.state === "revoked" && stoppedGrant.revoked_at,
    "V9 stopping the Codex session did not revoke its ephemeral provider capability.",
  );

  console.log(
    JSON.stringify(
      {
        ok: true,
        scenario: "V9-real-touch-id-better-stack-codex-mcp-capture",
        authorizationRequestId,
        humanCredential: {
          attestationFormat: approvingCredential.attestationFormat,
          deviceType: approvingCredential.deviceType,
          backedUp: approvingCredential.backedUp,
        },
        integrationInstanceId,
        bindingId: binding.id,
        setupPlanId,
        routeInventory: {
          command: setupPlan.routeInventory.command,
          version: setupPlan.routeInventory.version,
          sha256: setupPlan.routeInventory.sha256,
        },
        providerVerification: providerVerification.detail,
        sessionId: acceptedSessionId,
        capabilityGrant: {
          id: grant.id,
          routeKind: grant.route_kind,
          operations: JSON.parse(String(grant.operations_json)),
          resourceScope: JSON.parse(String(grant.resource_scope_json)),
          finalState: stoppedGrant.state,
        },
        sourceItemId: source.id,
        sourceRevisionId: revision.id,
        contentHash: revision.content_hash,
        itemCount: providerSnapshot.items.length,
        auditCreatedAt: audit.created_at,
      },
      null,
      2,
    ),
  );
} finally {
  if (sessionId) await stopSession(sessionId).catch(() => undefined);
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
        if (event.name.includes("capture_better_stack_uptime")) {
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
            note: "V9 live acceptance: allow this exact sanitized immutable provider capture once.",
          }),
        });
      }
      if (event.type === "user_input_request") {
        throw new Error("V9 actual Codex capture unexpectedly requested user input.");
      }
      if (event.type === "error" && event.fatal) {
        throw new Error(`V9 actual Codex capture failed: ${event.message}`);
      }
      if (sawTurn && event.type === "turn_finished") {
        return { text: text.trim(), captureCompleted, captureFailed };
      }
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
  }
  throw new Error(`Timed out waiting for V9 actual Codex capture session ${id}.`);
}

async function stopSession(id) {
  await jsonRequest(`/api/sessions/${encodeURIComponent(id)}/stop`, {
    method: "POST",
    body: "{}",
  });
}

async function jsonRequest(path, init = {}) {
  const response = await fetch(new URL(path, baseUrl), {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(20_000),
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}: ${safeError(body)}`);
  }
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
  if (!value) throw new Error(`Set ${name} for V9 live acceptance.`);
  return value;
}

function blobPath(sha256) {
  assert(/^[a-f0-9]{64}$/.test(sha256), "V9 content manifest contains an invalid blob hash.");
  return join(dataDir, "content", "sha256", sha256.slice(0, 2), sha256.slice(2, 4), sha256);
}

function containsForbiddenProviderField(value) {
  if (!value || typeof value !== "object") return false;
  const forbidden = new Set([
    "request_headers",
    "request_body",
    "environment_variables",
    "required_keyword",
    "response_content",
    "response_options",
    "response_url",
    "screenshot_url",
    "origin_url",
    "metadata",
  ]);
  return Object.entries(value).some(
    ([key, child]) => forbidden.has(key) || containsForbiddenProviderField(child),
  );
}

function hasSanitizedUrl(value) {
  if (value === undefined) return true;
  if (typeof value !== "string") return false;
  const url = new URL(value);
  return !url.username && !url.password && !url.search && !url.hash;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
