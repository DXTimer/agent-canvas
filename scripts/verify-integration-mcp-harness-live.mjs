import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readRecentRetainedRuntimeHistory } from "./retained-runtime-history.mjs";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { Database } from "bun:sqlite";

const TURN_TIMEOUT_MS = 240_000;
const DAEMON_TIMEOUT_MS = 20_000;
const EXPECTED_MARKER = "V2_REAL_MCP_SHARED_DEFINITION_64D9";
const PINNED_HYBRID_MARKER = "V6_PINNED_HYBRID_CONTEXT_2A71";
const V6_OBJECTIVE = "Join immutable pinned context with a fresh live provider result";
const FAILURE_MARKER = "TOOL_UNAVAILABLE";
const CAPTURE_ACK = "AGENT_PROVIDER_CAPTURE_OK";
const REFRESH_ACK = "AGENT_PROVIDER_REFRESH_OK";
const CAPTURE_DENIED_ACK = "CAPTURE_NOT_AUTHORIZED";
const NATIVE_CAPTURE_ACK = "NATIVE_PROVIDER_CAPTURE_OK";
const MANAGED_CLI_CAPTURE_ACK = "MANAGED_CLI_PROVIDER_CAPTURE_OK";
const LOCAL_FILE_CAPTURE_ACK = "LOCAL_FILE_PROVIDER_CAPTURE_OK";
const LOCAL_FILE_MARKER = "V2_REAL_LOCAL_FILE_CONTEXT_71C4";
const LOCAL_FILE_CLI_CAPTURE_ACK = "LOCAL_FILE_CLI_CAPTURE_OK";
const LOCAL_FILE_CLI_MARKER = "V2_REAL_LOCAL_FILE_CLI_CONTEXT_91D8";

const postgres = {
  host: process.env.AGENT_CANVAS_V2_POSTGRES_HOST?.trim() || "127.0.0.1",
  port: Number(process.env.AGENT_CANVAS_V2_POSTGRES_PORT ?? 5432),
  database: process.env.AGENT_CANVAS_V2_POSTGRES_DATABASE?.trim() || "postgres",
  username: requiredEnv("AGENT_CANVAS_V2_POSTGRES_USER"),
  password: requiredEnv("AGENT_CANVAS_V2_POSTGRES_PASSWORD"),
  adminUsername: process.env.AGENT_CANVAS_V2_POSTGRES_ADMIN_USER?.trim() || "postgres",
  adminPassword: requiredEnv("AGENT_CANVAS_V2_POSTGRES_ADMIN_PASSWORD"),
};

const codexPath = realExecutable("codex", "Codex");
const claudePath = realExecutable("claude", "Claude");
const codexVersion = executableVersion(codexPath, "Codex");
const claudeVersion = executableVersion(claudePath, "Claude");
const codexSha256 = fileSha256(codexPath);
const claudeSha256 = fileSha256(claudePath);

const cwd = resolve(".");
const daemonBinary = join(cwd, "dist", "agent-canvas-daemon");
const cliBinary = join(cwd, "dist", "agent-canvas");
const keychainLibrary = join(cwd, "dist", "libagent_canvas_keychain.dylib");
if (!existsSync(daemonBinary) || !existsSync(cliBinary) || !existsSync(keychainLibrary)) {
  throw new Error(
    "Build the compiled daemon, CLI, and macOS Keychain broker before V2 acceptance.",
  );
}

const codexModel = process.env.AGENT_CANVAS_V2_CODEX_MODEL?.trim() || configuredCodexModel();
if (!codexModel) {
  throw new Error(
    "Set AGENT_CANVAS_V2_CODEX_MODEL or configure an explicit model in ~/.codex/config.toml.",
  );
}

const port = await availablePort();
const baseUrl = `http://127.0.0.1:${port}`;
const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-canvas-v2-mcp-live-")));
const dataDir = join(root, "state");
const databasePath = join(dataDir, "agent-canvas.sqlite");
const acceptanceDaemonBinary = join(root, "agent-canvas-daemon-v2-acceptance");
const pinnedSourcePath = join(root, "v6-pinned-context.txt");
const localFileSourcePath = join(root, "agent-local-context.txt");
const localFileCliSourcePath = join(root, "agent-local-cli-context.txt");
writeFileSync(localFileSourcePath, `${LOCAL_FILE_MARKER}\n`, { mode: 0o600 });
writeFileSync(localFileCliSourcePath, `${LOCAL_FILE_CLI_MARKER}\n`, { mode: 0o600 });
const hostId = `v2-live-${randomUUID()}`;
const sessions = new Set();
const originalReaderPassword = postgres.password;
let activeReaderPassword = originalReaderPassword;
let daemonOutput = "";
let db;
let integrationInstanceId;
let daemon;
let daemonStdoutBuffer = "";
const controlWaiters = new Map();
const credentialCanaries = new Set([originalReaderPassword]);
const observableResponseBodies = [];
let phase = "initialize acceptance state";
let emergencyCleanupStarted = false;
let restoreDaemon;
let restoreDaemonOutput = "";

process.once("SIGINT", () => void emergencyCleanup("SIGINT"));
process.once("SIGTERM", () => void emergencyCleanup("SIGTERM"));

try {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  phase = "compile acceptance daemon wrapper";
  await compileAcceptanceDaemon();
  phase = "start compiled acceptance daemon wrapper";
  daemon = spawn(acceptanceDaemonBinary, [], {
    cwd,
    detached: process.platform !== "win32",
    env: {
      ...process.env,
      AGENT_CANVAS_DAEMON_PORT: String(port),
      AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
      AGENT_CANVAS_HOST_ID: hostId,
      AGENT_CANVAS_DATA_DIR: dataDir,
      AGENT_CANVAS_ALLOWED_ROOTS: `${cwd}:${root}`,
      AGENT_CANVAS_V2_STANDARD_DAEMON_BINARY: daemonBinary,
      AGENT_CANVAS_V2_KEYCHAIN_LIBRARY: keychainLibrary,
      AGENT_CANVAS_V2_LOCAL_FILES_ROOT: root,
      AGENT_CANVAS_V2_POSTGRES_HOST: postgres.host,
      AGENT_CANVAS_V2_POSTGRES_PORT: String(postgres.port),
      AGENT_CANVAS_V2_POSTGRES_DATABASE: postgres.database,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  daemon.stdout.on("data", consumeDaemonStdout);
  daemon.stderr.on("data", recordDaemonOutput);
  const initial = await sendAcceptanceCommand({
    kind: "initialize",
    username: postgres.username,
    password: originalReaderPassword,
  });
  assert(
    initial.ok &&
      initial.instanceId &&
      initial.bindingId &&
      initial.sourceSetupPlanId &&
      initial.codexSetupPlanId &&
      initial.nativeSetupPlanId &&
      initial.managedCliSetupPlanId &&
      initial.localFilesInstanceId &&
      initial.localFilesBindingId &&
      initial.localFilesSetupPlanId,
    "V2 initialization failed.",
  );
  integrationInstanceId = initial.instanceId;
  db = new Database(databasePath);
  await waitForDaemon();

  phase = "verify initial provider route and publish MCP definition";
  const verification = await jsonRequest(
    `/api/integration-instances/${encodeURIComponent(integrationInstanceId)}/verify`,
    { method: "POST", body: "{}" },
  );
  assert(verification.status === "active", "Initial MCP provider verification did not activate.");
  const localFilesVerification = await jsonRequest(
    `/api/integration-instances/${encodeURIComponent(initial.localFilesInstanceId)}/verify`,
    { method: "POST", body: "{}" },
  );
  assert(
    localFilesVerification.status === "active" && localFilesVerification.routeId === "native-files",
    "Actual local-files root verification did not activate the native route.",
  );
  const initialReuse = await sendAcceptanceCommand({
    kind: "reuse",
    bindingId: initial.bindingId,
  });
  assert(
    initialReuse.ok && initialReuse.setupPlanId === initial.codexSetupPlanId,
    "Verified initial binding was not approved for the Codex-only setup plan.",
  );
  const sourceSetupPlan = await jsonRequest(
    `/api/integration-setup-plans/${encodeURIComponent(initial.sourceSetupPlanId)}`,
  );
  assert(
    sourceSetupPlan.runtimeAdapters.length === 1 && sourceSetupPlan.runtimeAdapters[0] === "claude",
    "Source MCP setup plan did not authorize only the Claude adapter.",
  );
  const codexSetupPlan = await jsonRequest(
    `/api/integration-setup-plans/${encodeURIComponent(initial.codexSetupPlanId)}`,
  );
  assert(
    codexSetupPlan.runtimeAdapters.length === 1 && codexSetupPlan.runtimeAdapters[0] === "codex",
    "Reused MCP setup plan did not authorize only the Codex adapter.",
  );
  const routedAuthorization = await sendAcceptanceCommand({
    kind: "authorize-routes",
    username: postgres.username,
    password: activeReaderPassword,
  });
  assert(
    routedAuthorization.ok &&
      routedAuthorization.nativeBindingId &&
      routedAuthorization.managedCliBindingId,
    "Native and managed-CLI route authorization did not complete.",
  );
  initial.nativeBindingId = routedAuthorization.nativeBindingId;
  initial.managedCliBindingId = routedAuthorization.managedCliBindingId;
  const initialActiveBindings = (
    await jsonRequest(
      `/api/integration-authorization-bindings?instanceId=${encodeURIComponent(integrationInstanceId)}`,
    )
  ).filter((binding) => binding.state === "active");
  assert(
    initialActiveBindings.length === 3 &&
      [initial.bindingId, initial.nativeBindingId, initial.managedCliBindingId].every((id) =>
        initialActiveBindings.some((binding) => binding.id === id),
      ),
    "MCP, native, and managed-CLI setup did not begin with three exact host-local bindings.",
  );
  const initialBindingUses = db
    .prepare(
      `SELECT setup_plan_id, binding_id FROM integration_setup_plan_binding_uses
       WHERE binding_id = ? ORDER BY setup_plan_id`,
    )
    .all(initial.bindingId);
  assert(
    initialBindingUses.length === 2 &&
      initialBindingUses.some((use) => use.setup_plan_id === initial.sourceSetupPlanId) &&
      initialBindingUses.some((use) => use.setup_plan_id === initial.codexSetupPlanId),
    "One live binding was not explicitly authorized for the separate Claude and Codex MCP plans.",
  );
  const routedBindingUses = db
    .prepare(
      `SELECT setup_plan_id, binding_id FROM integration_setup_plan_binding_uses
       WHERE binding_id IN (?, ?) ORDER BY setup_plan_id`,
    )
    .all(initial.nativeBindingId, initial.managedCliBindingId);
  assert(
    routedBindingUses.length === 2 &&
      routedBindingUses.some(
        (use) =>
          use.binding_id === initial.nativeBindingId &&
          use.setup_plan_id === initial.nativeSetupPlanId,
      ) &&
      routedBindingUses.some(
        (use) =>
          use.binding_id === initial.managedCliBindingId &&
          use.setup_plan_id === initial.managedCliSetupPlanId,
      ),
    "Native and managed-CLI plans did not retain their distinct approved bindings.",
  );

  phase = "capture immutable PostgreSQL context through the host-bound static secret";
  const initialCaptureChallenge = randomBytes(8).toString("hex");
  const providerCaptureQuery = `SELECT marker || ':capture:${initialCaptureChallenge}:' || random()::text AS acceptance_value FROM context_acceptance_marker LIMIT 1`;
  const initialProviderCapture = await jsonRequest("/api/data-sources/capture-postgres", {
    method: "POST",
    body: JSON.stringify({
      connectionId: integrationInstanceId,
      title: "V10 credential containment provider capture",
      query: providerCaptureQuery,
      rowLimit: 1,
      byteLimit: 64 * 1024,
      timeoutMs: 10_000,
      sensitivity: "internal",
    }),
  });
  assert(
    initialProviderCapture.item?.id && initialProviderCapture.revision?.id,
    "Initial V10 provider capture did not create immutable source lineage.",
  );

  phase = "resolve runtime context and configure harnesses";
  const snapshot = await jsonRequest("/api/snapshot?scope=local");
  const context =
    snapshot.contexts.find((candidate) => candidate.hostId === hostId && candidate.path === cwd) ??
    snapshot.contexts[0];
  assert(context?.id, "V2 verifier could not resolve a local runtime context.");

  await jsonRequest("/api/provider-instances/codex-app-server", {
    method: "PATCH",
    body: JSON.stringify({
      enabled: true,
      config: { model: codexModel, approvalPolicy: "never", sandbox: "danger-full-access" },
    }),
  });
  await jsonRequest("/api/provider-instances/claude-sdk", {
    method: "PATCH",
    body: JSON.stringify({
      enabled: true,
      config: process.env.AGENT_CANVAS_V2_CLAUDE_MODEL?.trim()
        ? { model: process.env.AGENT_CANVAS_V2_CLAUDE_MODEL.trim() }
        : {},
    }),
  });

  phase = "prepare immutable pinned context for joined hybrid work";
  const canvasId = (await jsonRequest("/api/canvases"))[0]?.id;
  assert(canvasId, "V6 verifier could not initialize the default canvas.");
  const pinnedConnection = await jsonRequest("/api/data-connections", {
    method: "POST",
    body: JSON.stringify({ kind: "local-files", label: "V6 pinned hybrid acceptance" }),
  });
  writeFileSync(pinnedSourcePath, `${PINNED_HYBRID_MARKER}\n`, { mode: 0o600 });
  const pinnedCapture = await jsonRequest("/api/data-sources/capture-file", {
    method: "POST",
    body: JSON.stringify({
      connectionId: pinnedConnection.id,
      path: pinnedSourcePath,
      mode: "managed_copy",
      canvasId,
      sensitivity: "internal",
    }),
  });
  assert(pinnedCapture.objectId, "V6 pinned capture did not create a selectable object.");

  phase = "run same-objective pinned V6 work";
  const v6Pinned = await launchPinnedWork(context, canvasId, pinnedCapture.objectId);
  const v6PinnedTurn = await waitForPlainTurn(v6Pinned.session.id);
  assert(
    v6PinnedTurn.text.includes(PINNED_HYBRID_MARKER),
    `Pinned V6 work did not consume its immutable context; received ${v6PinnedTurn.text}.`,
  );
  assert(
    !v6PinnedTurn.text.includes(EXPECTED_MARKER),
    "Pinned V6 work incorrectly included live provider evidence.",
  );

  phase = "run same-objective live V6 work with expiring grant";
  const v6Live = await launchLiveWork(context, 60, initial.codexSetupPlanId);
  const v6LiveTurn = await waitForTurn(v6Live.session.id, 0, true);
  assertSuccessfulMcpTurn(v6LiveTurn, "live-only V6 work");
  assert(
    !v6LiveTurn.text.includes(PINNED_HYBRID_MARKER),
    "Live-only V6 work incorrectly included pinned context.",
  );

  phase = "run initial Codex MCP turn";
  const codexInitial = await launchHarness(
    "codex-cli",
    "codex-app-server",
    context.id,
    "Codex initial V2 MCP read",
    initial.codexSetupPlanId,
  );
  const codexInitialTurn = await waitForTurn(codexInitial.session.id, 0, true);
  assertSuccessfulMcpTurn(codexInitialTurn, "initial Codex");

  phase = "capture and refresh PostgreSQL context through the actual Codex MCP session";
  const agentCaptureChallenge = randomBytes(8).toString("hex");
  const agentCaptureQuery = `SELECT marker || ':agent-capture:${agentCaptureChallenge}:' || random()::text AS acceptance_value FROM context_acceptance_marker LIMIT 1`;
  const agentCapture = await launchProviderCaptureHarness(
    context.id,
    agentCaptureQuery,
    initial.nativeSetupPlanId,
  );
  const firstAgentCaptureTurn = await waitForCaptureTurn(agentCapture.session.id, 0);
  assert(
    firstAgentCaptureTurn.captureCompleted && firstAgentCaptureTurn.text.includes(CAPTURE_ACK),
    `Actual Codex did not complete provider capture; received ${firstAgentCaptureTurn.text}.`,
  );
  const agentCaptureExternalId = `query:${createHash("sha256").update(agentCaptureQuery).digest("hex")}`;
  const agentCapturedSource = db
    .prepare(
      "SELECT id, current_revision_id FROM source_items WHERE connection_id = ? AND external_id = ?",
    )
    .get(integrationInstanceId, agentCaptureExternalId);
  assert(
    agentCapturedSource?.id && agentCapturedSource.current_revision_id,
    "Actual Codex provider capture did not retain immutable source lineage.",
  );
  const firstAgentRevisionId = agentCapturedSource.current_revision_id;

  const secondAgentCaptureCursor = await eventCursor(agentCapture.session.id);
  await followUp(
    agentCapture.session.id,
    providerCapturePrompt(agentCaptureQuery, REFRESH_ACK, agentCapturedSource.id),
  );
  const secondAgentCaptureTurn = await waitForCaptureTurn(
    agentCapture.session.id,
    secondAgentCaptureCursor,
  );
  assert(
    secondAgentCaptureTurn.captureCompleted && secondAgentCaptureTurn.text.includes(REFRESH_ACK),
    `Actual Codex did not complete provider refresh; received ${secondAgentCaptureTurn.text}.`,
  );
  const refreshedAgentSource = db
    .prepare("SELECT current_revision_id FROM source_items WHERE id = ?")
    .get(agentCapturedSource.id);
  const agentRevisionCount = Number(
    db
      .prepare("SELECT count(*) AS count FROM source_revisions WHERE source_item_id = ?")
      .get(agentCapturedSource.id).count,
  );
  assert(
    refreshedAgentSource?.current_revision_id &&
      refreshedAgentSource.current_revision_id !== firstAgentRevisionId &&
      agentRevisionCount === 2,
    "Actual Codex refresh did not append a second immutable revision to the same source item.",
  );
  const agentCaptureAudit = db
    .prepare(
      `SELECT actor_id, source_item_id, source_revision_id, detail_json
       FROM external_data_audit
       WHERE action = 'integration.agent.capture.postgresql' AND actor_id = ?
       ORDER BY created_at`,
    )
    .all(agentCapture.session.id);
  assert(
    agentCaptureAudit.length === 2 &&
      agentCaptureAudit.every(
        (entry) =>
          entry.source_item_id === agentCapturedSource.id &&
          JSON.parse(String(entry.detail_json)).setupPlanId === initial.nativeSetupPlanId,
      ),
    "Agent provider capture audit did not retain exact session, source, and setup-plan provenance.",
  );

  phase = "capture PostgreSQL context through the native route from the actual Codex harness";
  const nativeCaptureQuery = `SELECT marker || ':native-agent-capture:${randomBytes(8).toString("hex")}:' || random()::text AS acceptance_value FROM context_acceptance_marker LIMIT 1`;
  const nativeCapture = await launchRoutedProviderCaptureHarness(
    context.id,
    nativeCaptureQuery,
    initial.nativeSetupPlanId,
    "Codex native provider capture",
    NATIVE_CAPTURE_ACK,
  );
  const nativeCaptureTurn = await waitForCaptureTurn(nativeCapture.session.id, 0);
  assert(
    nativeCaptureTurn.captureCompleted && nativeCaptureTurn.text.includes(NATIVE_CAPTURE_ACK),
    `Actual Codex did not complete native provider capture; received ${nativeCaptureTurn.text}.`,
  );
  const nativeCaptureEvidence = capturedQueryEvidence(nativeCaptureQuery);
  assert(
    nativeCaptureEvidence?.metadata.accessRoute === "native",
    "Native agent capture did not retain its native access-route provenance.",
  );

  phase = "capture PostgreSQL context through digest-bound managed psql from actual Codex";
  const managedCliCaptureQuery = `SELECT marker || ':managed-cli-agent-capture:${randomBytes(8).toString("hex")}:' || random()::text AS acceptance_value FROM context_acceptance_marker LIMIT 1`;
  const managedCliCapture = await launchRoutedProviderCaptureHarness(
    context.id,
    managedCliCaptureQuery,
    initial.managedCliSetupPlanId,
    "Codex managed psql provider capture",
    MANAGED_CLI_CAPTURE_ACK,
  );
  const managedCliCaptureTurn = await waitForCaptureTurn(managedCliCapture.session.id, 0);
  assert(
    managedCliCaptureTurn.captureCompleted &&
      managedCliCaptureTurn.text.includes(MANAGED_CLI_CAPTURE_ACK),
    `Actual Codex did not complete managed psql provider capture; received ${managedCliCaptureTurn.text}.`,
  );
  const managedCliCaptureEvidence = capturedQueryEvidence(managedCliCaptureQuery);
  const managedCliPlan = await jsonRequest(
    `/api/integration-setup-plans/${encodeURIComponent(initial.managedCliSetupPlanId)}`,
  );
  assert(
    managedCliCaptureEvidence?.metadata.accessRoute === "managed_cli" &&
      managedCliCaptureEvidence.metadata.routeInventorySha256 ===
        managedCliPlan.routeInventory.sha256 &&
      managedCliCaptureEvidence.metadata.routeInventoryVersion ===
        managedCliPlan.routeInventory.version,
    "Managed agent capture did not retain the exact setup-plan psql inventory.",
  );
  const routedCaptureAudit = db
    .prepare(
      `SELECT actor_id, detail_json FROM external_data_audit
       WHERE action = 'integration.agent.capture.postgresql'
         AND actor_id IN (?, ?)
       ORDER BY created_at`,
    )
    .all(nativeCapture.session.id, managedCliCapture.session.id);
  assert(
    routedCaptureAudit.length === 2 &&
      routedCaptureAudit.some((entry) => {
        const detail = JSON.parse(String(entry.detail_json));
        return (
          entry.actor_id === nativeCapture.session.id &&
          detail.setupPlanId === initial.nativeSetupPlanId &&
          detail.routeKind === "native"
        );
      }) &&
      routedCaptureAudit.some((entry) => {
        const detail = JSON.parse(String(entry.detail_json));
        return (
          entry.actor_id === managedCliCapture.session.id &&
          detail.setupPlanId === initial.managedCliSetupPlanId &&
          detail.routeKind === "managed_cli" &&
          detail.routeInventorySha256 === managedCliPlan.routeInventory.sha256
        );
      }),
    "Routed agent capture audit did not retain exact session, plan, route, and inventory provenance.",
  );
  phase = "capture a managed local file through the exact approved root from actual Codex";
  const localFileCapture = await launchLocalFileCaptureHarness(
    context.id,
    initial.localFilesInstanceId,
    initial.localFilesSetupPlanId,
    localFileSourcePath,
  );
  const localFileCaptureTurn = await waitForCaptureTurn(localFileCapture.session.id, 0);
  assert(
    localFileCaptureTurn.captureCompleted &&
      localFileCaptureTurn.text.includes(LOCAL_FILE_CAPTURE_ACK),
    `Actual Codex did not complete local-file capture; received ${localFileCaptureTurn.text}.`,
  );
  const localFileEvidence = capturedLocalFileEvidence(
    initial.localFilesInstanceId,
    localFileSourcePath,
  );
  assert(
    localFileEvidence?.metadata.captureMode === "managed_copy" &&
      localFileEvidence.metadata.sourcePath === localFileSourcePath &&
      localFileEvidence.content === `${LOCAL_FILE_MARKER}\n`,
    "Local-file agent capture did not persist the exact approved bytes and provenance.",
  );
  const localFileAudit = db
    .prepare(
      `SELECT actor_id, source_item_id, source_revision_id, detail_json
       FROM external_data_audit
       WHERE action = 'integration.agent.capture.local-file' AND actor_id = ?`,
    )
    .get(localFileCapture.session.id);
  assert(
    localFileAudit?.source_item_id === localFileEvidence.sourceItemId &&
      localFileAudit.source_revision_id === localFileEvidence.sourceRevisionId &&
      JSON.parse(String(localFileAudit.detail_json)).setupPlanId === initial.localFilesSetupPlanId,
    "Local-file capture audit did not retain exact session, source, and setup-plan provenance.",
  );
  phase = "capture a second managed local file through the compiled CLI from actual Codex";
  const localFileCliCapture = await launchLocalFileCliCaptureHarness(
    context.id,
    initial.localFilesInstanceId,
    initial.localFilesSetupPlanId,
    localFileCliSourcePath,
  );
  const localFileCliCaptureTurn = await waitForCliCaptureTurn(localFileCliCapture.session.id, 0);
  assert(
    localFileCliCaptureTurn.cliCompleted &&
      !localFileCliCaptureTurn.directCaptureAttempted &&
      localFileCliCaptureTurn.text.includes(LOCAL_FILE_CLI_CAPTURE_ACK),
    `Actual Codex did not complete the compiled CLI capture; received ${localFileCliCaptureTurn.text}.`,
  );
  const localFileCliEvidence = capturedLocalFileEvidence(
    initial.localFilesInstanceId,
    localFileCliSourcePath,
  );
  assert(
    localFileCliEvidence?.metadata.captureMode === "managed_copy" &&
      localFileCliEvidence.metadata.sourcePath === localFileCliSourcePath &&
      localFileCliEvidence.content === `${LOCAL_FILE_CLI_MARKER}\n`,
    "Compiled CLI capture did not persist the exact approved bytes and provenance.",
  );
  const localFileCliAudit = db
    .prepare(
      `SELECT actor_id, source_item_id, source_revision_id, detail_json
       FROM external_data_audit
       WHERE action = 'integration.agent.capture.local-file' AND actor_id = ?`,
    )
    .get(localFileCliCapture.session.id);
  assert(
    localFileCliAudit?.source_item_id === localFileCliEvidence.sourceItemId &&
      localFileCliAudit.source_revision_id === localFileCliEvidence.sourceRevisionId &&
      JSON.parse(String(localFileCliAudit.detail_json)).setupPlanId ===
        initial.localFilesSetupPlanId,
    "Compiled CLI capture audit did not retain exact session, source, and setup-plan provenance.",
  );
  const nativeRevocation = await sendAcceptanceCommand({
    kind: "revoke",
    bindingId: initial.nativeBindingId,
  });
  const managedCliRevocation = await sendAcceptanceCommand({
    kind: "revoke",
    bindingId: initial.managedCliBindingId,
  });
  const localFilesRevocation = await sendAcceptanceCommand({
    kind: "revoke",
    bindingId: initial.localFilesBindingId,
  });
  assert(
    nativeRevocation.state === "revoked" &&
      managedCliRevocation.state === "revoked" &&
      localFilesRevocation.state === "revoked",
    "Route-specific acceptance bindings were not revoked after their bounded captures.",
  );

  phase = "run initial Claude MCP turn";
  const claude = await launchHarness(
    "claude-code",
    "claude-sdk",
    context.id,
    "Claude initial V2 MCP read",
    initial.sourceSetupPlanId,
  );
  const claudeInitialTurn = await waitForTurn(claude.session.id, 0, true);
  assertSuccessfulMcpTurn(claudeInitialTurn, "initial Claude");
  const claudeDeniedCaptureQuery = `SELECT marker || ':denied-capture:${randomBytes(8).toString("hex")}:' || random()::text AS acceptance_value FROM context_acceptance_marker LIMIT 1`;
  const claudeDeniedCaptureCursor = await eventCursor(claude.session.id);
  await followUp(
    claude.session.id,
    `Invoke the agent-canvas tool capture_postgresql_context exactly once with integrationInstanceId "${integrationInstanceId}", capabilityProfileId "read-query", query "${claudeDeniedCaptureQuery}", title "Read-only grant denial", rowLimit 1, byteLimit 65536, timeoutMs 10000, and sensitivity "confidential". If and only if the tool fails because this session lacks capture authority, reply with only ${CAPTURE_DENIED_ACK}. Do not reuse an earlier result.`,
  );
  const claudeDeniedCaptureTurn = await waitForCaptureTurn(
    claude.session.id,
    claudeDeniedCaptureCursor,
    false,
  );
  assert(
    claudeDeniedCaptureTurn.captureFailed &&
      claudeDeniedCaptureTurn.text.includes(CAPTURE_DENIED_ACK),
    `Read-only Claude grant did not fail capture explicitly; received ${claudeDeniedCaptureTurn.text}.`,
  );
  assert(
    !db
      .prepare("SELECT 1 FROM source_items WHERE connection_id = ? AND external_id = ?")
      .get(
        integrationInstanceId,
        `query:${createHash("sha256").update(claudeDeniedCaptureQuery).digest("hex")}`,
      ),
    "A denied read-only session capture created source state.",
  );

  phase = "deny incompatible binding reuse in both actual harnesses";
  const incompatibleProfileId = "incompatible-v2-live-profile";
  const incompatibleUpdate = db
    .prepare(
      `UPDATE integration_authorization_bindings
       SET authorization_profile_id = ?
       WHERE id = ? AND state = 'active'`,
    )
    .run(incompatibleProfileId, initial.bindingId);
  assert(
    incompatibleUpdate.changes === 1,
    "V2 verifier could not install the incompatible active-binding condition.",
  );
  try {
    const incompatibleBinding = (
      await jsonRequest(
        `/api/integration-authorization-bindings?instanceId=${encodeURIComponent(integrationInstanceId)}`,
      )
    ).find((binding) => binding.id === initial.bindingId);
    assert(
      incompatibleBinding?.state === "active" &&
        incompatibleBinding.authorizationProfileId === incompatibleProfileId,
      "V2 incompatible-binding condition was not visible through the daemon boundary.",
    );

    const codexIncompatibleCursor = await eventCursor(codexInitial.session.id);
    await followUp(codexInitial.session.id, revokedQueryPrompt());
    const codexIncompatible = await waitForTurn(
      codexInitial.session.id,
      codexIncompatibleCursor,
      false,
    );
    assertUnavailableMcpTurn(codexIncompatible, "Codex with incompatible binding");

    const claudeIncompatibleCursor = await eventCursor(claude.session.id);
    await followUp(claude.session.id, revokedQueryPrompt());
    const claudeIncompatible = await waitForTurn(
      claude.session.id,
      claudeIncompatibleCursor,
      false,
    );
    assertUnavailableMcpTurn(claudeIncompatible, "Claude with incompatible binding");

    const denialGrantStates = db
      .prepare(
        `SELECT session_id, state FROM context_capability_grants
         WHERE session_id IN (?, ?)`,
      )
      .all(codexInitial.session.id, claude.session.id);
    assert(
      denialGrantStates.length === 2 &&
        denialGrantStates.every((grant) => grant.state === "active"),
      "V2 incompatible-binding denial was confounded by an unavailable session grant.",
    );
  } finally {
    const restoredUpdate = db
      .prepare(
        `UPDATE integration_authorization_bindings
         SET authorization_profile_id = 'database-readonly'
         WHERE id = ? AND authorization_profile_id = ?`,
      )
      .run(initial.bindingId, incompatibleProfileId);
    assert(
      restoredUpdate.changes === 1,
      "V2 verifier could not restore the compatible active binding after denial.",
    );
  }

  phase = "revoke only the initial Codex session grant";
  await jsonRequest(`/api/sessions/${encodeURIComponent(codexInitial.session.id)}/stop`, {
    method: "POST",
    body: "{}",
  });
  const stoppedGrant = db
    .prepare("SELECT state FROM context_capability_grants WHERE session_id = ?")
    .get(codexInitial.session.id);
  const claudeGrant = db
    .prepare("SELECT state FROM context_capability_grants WHERE session_id = ?")
    .get(claude.session.id);
  assert(stoppedGrant?.state === "revoked", "Stopping Codex did not revoke only its grant.");
  assert(claudeGrant?.state === "active", "Stopping Codex incorrectly revoked Claude's grant.");
  const claudeAfterCodexStopCursor = await eventCursor(claude.session.id);
  await followUp(claude.session.id, successfulQueryPrompt("Prove Claude remains active"));
  const claudeAfterCodexStop = await waitForTurn(
    claude.session.id,
    claudeAfterCodexStopCursor,
    true,
  );
  assertSuccessfulMcpTurn(claudeAfterCodexStop, "Claude after independent Codex stop");

  phase = "rotate the real PostgreSQL credential and binding";
  const rotatedReaderPassword = randomBytes(32).toString("base64url");
  credentialCanaries.add(rotatedReaderPassword);
  await setReaderPassword(rotatedReaderPassword);
  activeReaderPassword = rotatedReaderPassword;
  const rotated = await sendAcceptanceCommand({
    kind: "rotate",
    username: postgres.username,
    password: rotatedReaderPassword,
  });
  assert(rotated.ok && rotated.bindingId, "V2 credential binding rotation failed.");
  const rotatedVerification = await jsonRequest(
    `/api/integration-instances/${encodeURIComponent(integrationInstanceId)}/verify`,
    { method: "POST", body: "{}" },
  );
  assert(rotatedVerification.status === "active", "Rotated MCP binding did not verify.");
  const rotatedReuse = await sendAcceptanceCommand({
    kind: "reuse",
    bindingId: rotated.bindingId,
  });
  assert(
    rotatedReuse.ok && rotatedReuse.bindingId === rotated.bindingId,
    "Verified rotated binding was not re-approved for the Codex-only setup plan.",
  );
  const refreshedProviderCapture = await jsonRequest(
    `/api/data-sources/${encodeURIComponent(initialProviderCapture.item.id)}/refresh`,
    {
      method: "POST",
      body: JSON.stringify({
        title: "V10 credential containment provider refresh",
        query: providerCaptureQuery,
        rowLimit: 1,
        byteLimit: 64 * 1024,
        timeoutMs: 10_000,
        sensitivity: "internal",
      }),
    },
  );
  assert(
    refreshedProviderCapture.item.id === initialProviderCapture.item.id &&
      refreshedProviderCapture.revision.id !== initialProviderCapture.revision.id,
    "Rotated V10 provider refresh did not append a distinct immutable revision.",
  );
  const bindingsAfterRotation = await jsonRequest(
    `/api/integration-authorization-bindings?instanceId=${encodeURIComponent(integrationInstanceId)}`,
  );
  assert(
    bindingsAfterRotation.some(
      (binding) => binding.id === initial.bindingId && binding.state === "revoked",
    ),
    "Credential rotation did not revoke the previous binding.",
  );
  assert(
    bindingsAfterRotation.some(
      (binding) => binding.id === rotated.bindingId && binding.state === "active",
    ),
    "Credential rotation did not activate the replacement binding.",
  );
  assert(
    bindingsAfterRotation.filter((binding) => binding.state === "active").length === 1,
    "Credential rotation left more than one active binding available for adapter reuse.",
  );
  const rotatedCodexUses = db
    .prepare(
      `SELECT binding_id FROM integration_setup_plan_binding_uses
       WHERE setup_plan_id = ? ORDER BY binding_id`,
    )
    .all(initial.codexSetupPlanId);
  assert(
    rotatedCodexUses.length === 1 && rotatedCodexUses[0].binding_id === rotated.bindingId,
    "Fresh approval did not replace the reused Codex plan's revoked binding after rotation.",
  );

  const claudeAfterRotationCursor = await eventCursor(claude.session.id);
  await followUp(claude.session.id, successfulQueryPrompt("Use the rotated binding"));
  const claudeAfterRotation = await waitForTurn(claude.session.id, claudeAfterRotationCursor, true);
  assertSuccessfulMcpTurn(claudeAfterRotation, "Claude after credential rotation");

  phase = "run joined Codex hybrid work through the rotated binding";
  const codexHybrid = await launchHybridWork(
    context,
    canvasId,
    pinnedCapture.objectId,
    initial.codexSetupPlanId,
  );
  const codexHybridTurn = await waitForTurn(codexHybrid.session.id, 0, true);
  assertSuccessfulMcpTurn(codexHybridTurn, "Codex hybrid work after credential rotation");
  assert(
    codexHybridTurn.text.includes(PINNED_HYBRID_MARKER),
    `Codex hybrid work did not consume pinned context; received ${codexHybridTurn.text}.`,
  );
  const hybridRun = await jsonRequest(`/api/work/runs/${encodeURIComponent(codexHybrid.run.id)}`);
  assert(hybridRun.contextMode === "hybrid", "Joined V6 work did not retain hybrid mode.");
  assert(hybridRun.contextPackageId, "Joined V6 work did not retain its context package.");
  assert(
    hybridRun.capabilityGrantIds.length === 1,
    "Joined V6 work did not retain one live grant.",
  );
  assert(
    hybridRun.routeSnapshot.some(
      (route) => route.integrationInstanceId === integrationInstanceId && route.routeKind === "mcp",
    ),
    "Joined V6 work did not retain its MCP route provenance.",
  );
  assert(
    hybridRun.runtimeSnapshot.some(
      (runtime) =>
        runtime.sessionId === codexHybrid.session.id &&
        runtime.providerInstanceId === "codex-app-server",
    ),
    "Joined V6 work did not retain its real runtime provenance.",
  );
  const capturedHybridBytes = Buffer.from(`${codexHybridTurn.text}\n`, "utf8");
  const capturedHybridSha256 = createHash("sha256").update(capturedHybridBytes).digest("hex");
  await blobRequest(capturedHybridSha256, capturedHybridBytes);
  const capturedHybridOutput = await jsonRequest(
    `/api/work/runs/${encodeURIComponent(codexHybrid.run.id)}/outputs`,
    {
      method: "POST",
      body: JSON.stringify({
        sessionId: codexHybrid.session.id,
        kind: "report",
        title: "V6 pinned and live acceptance report",
        contentRef: `agent-canvas://blobs/${capturedHybridSha256}`,
        contentSha256: capturedHybridSha256,
        metadata: {
          acceptanceScenario: "V6",
          contextMode: hybridRun.contextMode,
          contextPackageId: hybridRun.contextPackageId,
          capabilityGrantIds: hybridRun.capabilityGrantIds,
        },
      }),
    },
  );
  const promotedHybridOutput = await jsonRequest(
    `/api/work/runs/${encodeURIComponent(codexHybrid.run.id)}/outputs/${encodeURIComponent(capturedHybridOutput.id)}/promote`,
    { method: "POST", body: JSON.stringify({ sensitivity: "internal" }) },
  );
  assert(
    promotedHybridOutput.promotedSourceItemId,
    "Joined V6 live result was not promoted into reusable context lineage.",
  );

  phase = "verify real V6 capability-grant TTL expiry";
  const liveRun = await jsonRequest(`/api/work/runs/${encodeURIComponent(v6Live.run.id)}`);
  assert(liveRun.contextMode === "live", "Same-objective V6 live run did not retain live mode.");
  assert(liveRun.capabilityGrantIds.length === 1, "V6 live run did not retain one grant.");
  await waitForGrantExpiry(liveRun.capabilityGrantIds[0]);
  const expiredLiveHealth = await jsonRequest(
    `/api/work/runs/${encodeURIComponent(v6Live.run.id)}/dependency-health`,
  );
  assert(expiredLiveHealth.state !== "ready", "Expired V6 live work still reported ready.");
  assert(
    expiredLiveHealth.issues.some((issue) => issue.code === "capability_grant_unavailable"),
    "Expired V6 live work did not expose its unavailable capability grant.",
  );
  const expiredLiveCursor = await eventCursor(v6Live.session.id);
  await followUp(v6Live.session.id, revokedQueryPrompt());
  const expiredLiveTurn = await waitForTurn(v6Live.session.id, expiredLiveCursor, false);
  assertUnavailableMcpTurn(expiredLiveTurn, "Codex after capability-grant expiry");

  phase = "rerun V6 live work with a fresh grant after TTL expiry";
  const v6LiveRerun = await jsonRequest(
    `/api/work/runs/${encodeURIComponent(v6Live.run.id)}/rerun`,
    { method: "POST", body: "{}" },
  );
  assert(
    v6LiveRerun?.run?.id && v6LiveRerun?.session?.id,
    "V6 live rerun did not return run/session ids.",
  );
  sessions.add(v6LiveRerun.session.id);
  const v6LiveRerunTurn = await waitForTurn(v6LiveRerun.session.id, 0, true);
  assertSuccessfulMcpTurn(v6LiveRerunTurn, "V6 live rerun with refreshed grant");
  const refreshedLiveRun = await jsonRequest(
    `/api/work/runs/${encodeURIComponent(v6LiveRerun.run.id)}`,
  );
  assert(refreshedLiveRun.form === "template_rerun", "V6 rerun did not retain rerun form.");
  assert(
    refreshedLiveRun.capabilityGrantIds.length === 1 &&
      refreshedLiveRun.capabilityGrantIds[0] !== liveRun.capabilityGrantIds[0],
    "V6 rerun did not receive a replacement session grant.",
  );

  phase = "revoke the final provider binding";
  const revoked = await sendAcceptanceCommand({
    kind: "revoke",
    bindingId: rotated.bindingId,
  });
  assert(revoked.ok && revoked.state === "revoked", "V2 final binding revocation failed.");
  const revokedBindings = await jsonRequest(
    `/api/integration-authorization-bindings?instanceId=${encodeURIComponent(integrationInstanceId)}`,
  );
  assert(
    revokedBindings.every((binding) => binding.state === "revoked"),
    "Final revocation left a usable provider binding.",
  );

  const claudeRevokedCursor = await eventCursor(claude.session.id);
  await followUp(claude.session.id, revokedQueryPrompt());
  const claudeRevoked = await waitForTurn(claude.session.id, claudeRevokedCursor, false);
  assertUnavailableMcpTurn(claudeRevoked, "Claude after binding revocation");

  const codexRevokedCursor = await eventCursor(codexHybrid.session.id);
  await followUp(codexHybrid.session.id, revokedQueryPrompt());
  const codexRevoked = await waitForTurn(codexHybrid.session.id, codexRevokedCursor, false);
  assertUnavailableMcpTurn(codexRevoked, "Codex after binding revocation");

  phase = "verify hybrid work degradation after provider revocation";
  const hybridHealth = await jsonRequest(
    `/api/work/runs/${encodeURIComponent(codexHybrid.run.id)}/dependency-health`,
  );
  assert(hybridHealth.state !== "ready", "Revoked hybrid work still reported ready.");
  assert(
    hybridHealth.issues.some(
      (issue) =>
        issue.code === "authorization_unavailable" &&
        issue.integrationInstanceId === integrationInstanceId,
    ),
    "Revoked hybrid work did not expose its unavailable provider authorization.",
  );

  phase = "verify portable definition containment";
  const definition = (await jsonRequest("/api/library?scope=local")).mcps.find(
    (candidate) => candidate.definition.id === `agent-canvas-${integrationInstanceId}`,
  );
  assert(definition, "The shared credential-free Library MCP definition is missing.");
  const portableDefinition = JSON.stringify(definition.definition);
  assert(!portableDefinition.includes(originalReaderPassword), "Portable MCP leaked old secret.");
  assert(
    !portableDefinition.includes(rotatedReaderPassword),
    "Portable MCP leaked rotated secret.",
  );

  phase = "exercise audit snapshot and portable backup surfaces";
  const containmentAudit = await jsonRequest("/api/external-data/audit?limit=500");
  const containmentSnapshot = await jsonRequest("/api/snapshot?scope=local");
  const containmentCatalog = await jsonRequest("/api/integrations");
  const portableBackup = await jsonRequest("/api/backups/export", {
    method: "POST",
    body: "{}",
  });
  assert(
    portableBackup.excluded.includes("provider-credentials"),
    "Portable backup did not declare provider credentials excluded.",
  );
  assert(
    portableBackup.tables.integration_authorization_bindings === undefined,
    "Portable backup unexpectedly included authorization bindings.",
  );
  assert(
    portableBackup.tables.integration_setup_plan_binding_uses === undefined,
    "Portable backup unexpectedly included host-local plan binding uses.",
  );

  phase = "exercise scheduled backup validation and same-host restore";
  const scheduledState = await jsonRequest("/api/backups/schedule", {
    method: "PATCH",
    body: JSON.stringify({
      enabled: false,
      scope: "local",
      destinationDir: join(root, "scheduled-backups"),
      retention: { maxBackups: 2, maxAgeDays: 30 },
    }),
  });
  assert(
    scheduledState.policy.id === "agent-canvas-portable-state",
    "Scheduled backup did not expose the containment policy.",
  );
  const scheduledBackup = await jsonRequest("/api/backups/run", {
    method: "POST",
    body: "{}",
  });
  assert(scheduledBackup.status === "complete", "Scheduled containment backup did not complete.");
  const scheduledValidation = await jsonRequest(
    `/api/backups/scheduled/${encodeURIComponent(scheduledBackup.id)}/validate`,
    { method: "POST", body: "{}" },
  );
  assert(
    scheduledValidation.valid && scheduledValidation.compatible,
    "Scheduled containment backup did not pass integrity validation.",
  );
  const scheduledRestore = await jsonRequest(
    `/api/backups/scheduled/${encodeURIComponent(scheduledBackup.id)}/restore`,
    { method: "POST", body: "{}" },
  );
  assert(
    scheduledRestore.validation.valid && scheduledRestore.result.ok,
    "Scheduled containment backup did not restore.",
  );

  phase = "restore portable backup onto a fresh host without authority";
  const restored = await restorePortableBackup(portableBackup);
  restoreDaemon = restored.daemon;
  const restoredInstances = await jsonRequestAt(
    restored.baseUrl,
    "/api/integration-instances",
    {},
    "restored-host",
  );
  const restoredInstance = restoredInstances.find(
    (candidate) => candidate.id === integrationInstanceId,
  );
  assert(restoredInstance, "Fresh restored host did not retain the portable integration instance.");
  assert(
    restoredInstance.hostId === restored.hostId && restoredInstance.status === "error",
    "Fresh restored host did not surface the integration as authorization-missing.",
  );
  const restoredBindings = await jsonRequestAt(
    restored.baseUrl,
    `/api/integration-authorization-bindings?instanceId=${encodeURIComponent(integrationInstanceId)}`,
    {},
    "restored-host",
  );
  assert(restoredBindings.length === 0, "Portable restore carried authorization to another host.");
  const restoredVerification = await requestExpectFailure(
    restored.baseUrl,
    `/api/integration-instances/${encodeURIComponent(integrationInstanceId)}/verify`,
    { method: "POST", body: "{}" },
    "restored-host",
  );
  const restoredVerificationDetail = safeErrorDetail(restoredVerification.body);
  assert(
    restoredVerification.status === 400 &&
      /not enabled|no verifiable authorization binding/i.test(restoredVerificationDetail),
    `Credential-less restored provider verification did not report unavailable authorization (status ${restoredVerification.status}).`,
  );
  const restoredBackup = await jsonRequestAt(
    restored.baseUrl,
    "/api/backups/export",
    { method: "POST", body: "{}" },
    "restored-host",
  );
  assert(
    restoredBackup.excluded.includes("provider-credentials"),
    "Fresh host re-export did not retain credential exclusion.",
  );

  phase = "verify actual Keychain removal and full static-secret MCP canary containment";
  assertAcceptanceKeychainItemsAbsent(acceptanceSecretRefs());
  const canaryScan = assertCredentialCanaryContainment({
    responseBodies: observableResponseBodies,
    roots: [dataDir, restored.dataDir, join(root, "scheduled-backups")],
    memorySurfaces: [
      { name: "source-daemon-output", value: daemonOutput },
      { name: "restore-daemon-output", value: restoreDaemonOutput },
      { name: "portable-definition", value: portableDefinition },
      { name: "audit", value: JSON.stringify(containmentAudit) },
      { name: "snapshot", value: JSON.stringify(containmentSnapshot) },
      { name: "catalog", value: JSON.stringify(containmentCatalog) },
    ],
  });

  console.log(
    JSON.stringify(
      {
        ok: true,
        scenario: "V2-V6-V10-real-harness-provider-mcp",
        daemon: "compiled acceptance wrapper running the actual agent-canvas daemon module",
        provider: {
          kind: "PostgreSQL",
          endpoint: `${postgres.host}:${postgres.port}/${postgres.database}`,
          authentication: "SCRAM static secret through macOS Keychain",
          observed: EXPECTED_MARKER,
        },
        portableMcpDefinitionId: definition.definition.id,
        harnesses: {
          codex: {
            version: codexVersion,
            executableSha256: codexSha256,
            providerInstanceId: "codex-app-server",
            sessionIds: [
              codexInitial.session.id,
              agentCapture.session.id,
              nativeCapture.session.id,
              managedCliCapture.session.id,
              localFileCapture.session.id,
              localFileCliCapture.session.id,
              codexHybrid.session.id,
            ],
            approvals: codexInitialTurn.approvals + codexHybridTurn.approvals,
          },
          claude: {
            version: claudeVersion,
            executableSha256: claudeSha256,
            providerInstanceId: "claude-sdk",
            sessionId: claude.session.id,
            approvals:
              claudeInitialTurn.approvals +
              claudeAfterCodexStop.approvals +
              claudeAfterRotation.approvals,
          },
        },
        lifecycle: {
          agentProviderCaptureAndRefresh: {
            sessionId: agentCapture.session.id,
            sourceItemId: agentCapturedSource.id,
            firstRevisionId: firstAgentRevisionId,
            refreshedRevisionId: refreshedAgentSource.current_revision_id,
            revisionCount: agentRevisionCount,
            setupPlanId: initial.nativeSetupPlanId,
            readOnlyClaudeCaptureDenied: true,
          },
          routedAgentProviderCapture: {
            native: {
              sessionId: nativeCapture.session.id,
              setupPlanId: initial.nativeSetupPlanId,
              sourceItemId: nativeCaptureEvidence.sourceItemId,
              sourceRevisionId: nativeCaptureEvidence.sourceRevisionId,
              accessRoute: nativeCaptureEvidence.metadata.accessRoute,
            },
            managedCli: {
              sessionId: managedCliCapture.session.id,
              setupPlanId: initial.managedCliSetupPlanId,
              sourceItemId: managedCliCaptureEvidence.sourceItemId,
              sourceRevisionId: managedCliCaptureEvidence.sourceRevisionId,
              accessRoute: managedCliCaptureEvidence.metadata.accessRoute,
              routeInventorySha256: managedCliCaptureEvidence.metadata.routeInventorySha256,
              routeInventoryVersion: managedCliCaptureEvidence.metadata.routeInventoryVersion,
            },
            localFiles: {
              sessionId: localFileCapture.session.id,
              setupPlanId: initial.localFilesSetupPlanId,
              sourceItemId: localFileEvidence.sourceItemId,
              sourceRevisionId: localFileEvidence.sourceRevisionId,
              captureMode: localFileEvidence.metadata.captureMode,
              actualManagedBytesVerified: true,
            },
            compiledCliLocalFiles: {
              sessionId: localFileCliCapture.session.id,
              setupPlanId: initial.localFilesSetupPlanId,
              sourceItemId: localFileCliEvidence.sourceItemId,
              sourceRevisionId: localFileCliEvidence.sourceRevisionId,
              captureMode: localFileCliEvidence.metadata.captureMode,
              commandObserved: localFileCliCaptureTurn.command,
              directMcpCaptureSubstitutionDenied: true,
              actualManagedBytesVerified: true,
            },
          },
          independentCodexGrantRevoked: true,
          claudeGrantRemainedActive: true,
          credentialRotated: true,
          bothHarnessesUsedRotatedBinding: true,
          finalBindingRevoked: true,
          bothHarnessesObservedRevocation: true,
        },
        V6: {
          objective: V6_OBJECTIVE,
          contextModes: [v6Pinned.run.contextMode, liveRun.contextMode, hybridRun.contextMode],
          pinnedRunId: v6Pinned.run.id,
          liveRunId: liveRun.id,
          workRunId: hybridRun.id,
          sessionId: codexHybrid.session.id,
          contextPackageId: hybridRun.contextPackageId,
          capabilityGrantIds: hybridRun.capabilityGrantIds,
          routeSnapshot: hybridRun.routeSnapshot,
          runtimeSnapshot: hybridRun.runtimeSnapshot,
          capturedOutputId: capturedHybridOutput.id,
          promotedSourceItemId: promotedHybridOutput.promotedSourceItemId,
          dependencyHealthAfterRevocation: hybridHealth,
          dependencyHealthAfterGrantExpiry: expiredLiveHealth,
          liveRerunId: refreshedLiveRun.id,
          liveRerunGrantIds: refreshedLiveRun.capabilityGrantIds,
          observed: [PINNED_HYBRID_MARKER, EXPECTED_MARKER],
        },
        V10: {
          authorizationClassesVerified: ["static_secret", "mcp_session_grant"],
          bindingUseVerified: [
            "new",
            "compatible_reuse_across_claude_and_codex",
            "separate_adapter_plan_reuse_one_host_binding",
            "incompatible_reuse_denied_across_claude_and_codex",
          ],
          lifecycle: [
            "setup",
            "activation",
            "capture",
            "work",
            "credential_rotation",
            "refresh",
            "provider_failure",
            "audit",
            "snapshot",
            "portable_backup",
            "scheduled_backup",
            "same_host_restore",
            "cross_host_restore",
            "removal",
          ],
          secretBackend: "actual macOS Keychain",
          portableRestoreHostId: restored.hostId,
          restoredBindingCount: restoredBindings.length,
          restoredProviderVerificationStatus: restoredVerification.status,
          restoredProviderVerificationDetail: restoredVerificationDetail,
          canaryScan,
        },
        limitations: [
          "Binding setup used an acceptance-only fixture, not real Touch ID; V1/V11 remain pending.",
          "PostgreSQL does not satisfy V2's document_project_saas manifest class; Linear/Notion live evidence remains pending.",
          "V10 OAuth-style secrets and physical cross-host reauthorization remain pending real acceptance.",
        ],
      },
      null,
      2,
    ),
  );
} catch (error) {
  const message =
    error instanceof Error
      ? error.stack?.trim() || error.message || error.name
      : String(error) || "Unknown verifier failure";
  const diagnostics = await collectFailureDiagnostics().catch((diagnosticError) => ({
    diagnosticError:
      diagnosticError instanceof Error ? diagnosticError.message : String(diagnosticError),
  }));
  console.error(
    `V2 live phase: ${phase}\n${redact(message)}\nSafe runtime diagnostics:\n${redact(
      JSON.stringify(diagnostics, null, 2),
    )}\nDaemon output:\n${redact(daemonOutput)}`,
  );
  process.exitCode = 1;
} finally {
  const orphanedSecretRefs = acceptanceSecretRefs();
  await Promise.all(
    [...sessions].map((sessionId) =>
      fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/stop`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(5_000),
      }).catch(() => undefined),
    ),
  );
  if (daemon && !daemon.killed) {
    await sendAcceptanceCommand({ kind: "cleanup" }, 10_000).catch(() => undefined);
  }
  if (daemon) await terminate(daemon);
  if (restoreDaemon) await terminate(restoreDaemon);
  deleteAcceptanceKeychainItems(orphanedSecretRefs);
  if (activeReaderPassword !== originalReaderPassword) {
    try {
      await setReaderPassword(originalReaderPassword);
    } catch (error) {
      process.exitCode = 1;
      console.error(`V2 cleanup could not restore PostgreSQL: ${redact(error)}`);
    }
  }
  db?.close();
  postgres.password = "";
  postgres.adminPassword = "";
  activeReaderPassword = "";
  credentialCanaries.clear();
  rmSync(root, { recursive: true, force: true });
}

process.exit(process.exitCode ?? 0);

async function compileAcceptanceDaemon() {
  const child = spawn(
    "bun",
    [
      "build",
      "--compile",
      "--target=bun",
      "--outfile",
      acceptanceDaemonBinary,
      join(cwd, "scripts", "integration-mcp-acceptance-daemon.ts"),
    ],
    { cwd, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk.toString()));
  child.stderr.on("data", (chunk) => (output += chunk.toString()));
  const [code] = await once(child, "exit");
  if (code !== 0 || !existsSync(acceptanceDaemonBinary)) {
    throw new Error(`Could not compile the V2 acceptance daemon wrapper: ${output}`);
  }
  copyFileSync(keychainLibrary, join(root, "libagent_canvas_keychain.dylib"));
}

function recordDaemonOutput(chunk) {
  daemonOutput = `${daemonOutput}${chunk.toString()}`.slice(-30_000);
}

function consumeDaemonStdout(chunk) {
  const text = chunk.toString();
  recordDaemonOutput(text);
  daemonStdoutBuffer += text;
  let newline = daemonStdoutBuffer.indexOf("\n");
  while (newline >= 0) {
    const line = daemonStdoutBuffer.slice(0, newline);
    daemonStdoutBuffer = daemonStdoutBuffer.slice(newline + 1);
    if (line.startsWith("ACCEPTANCE_CONTROL ")) {
      try {
        const response = JSON.parse(line.slice("ACCEPTANCE_CONTROL ".length));
        const waiter = controlWaiters.get(response.id);
        if (waiter) {
          controlWaiters.delete(response.id);
          clearTimeout(waiter.timeout);
          if (response.ok) waiter.resolve(response);
          else waiter.reject(new Error(response.error || "V2 acceptance control failed."));
        }
      } catch {
        // Invalid control output is retained in daemon diagnostics and ignored.
      }
    }
    newline = daemonStdoutBuffer.indexOf("\n");
  }
}

function sendAcceptanceCommand(command, timeoutMs = 30_000) {
  if (!daemon?.stdin?.writable) {
    return Promise.reject(new Error("V2 acceptance daemon control pipe is unavailable."));
  }
  const id = randomUUID();
  const kind = command.kind;
  const payload = Buffer.from(`${JSON.stringify({ id, ...command })}\n`, "utf8");
  if ("password" in command) command.password = "";
  return new Promise((resolveCommand, rejectCommand) => {
    const timeout = setTimeout(() => {
      controlWaiters.delete(id);
      rejectCommand(new Error(`V2 acceptance control ${kind} timed out.`));
    }, timeoutMs);
    controlWaiters.set(id, { resolve: resolveCommand, reject: rejectCommand, timeout });
    daemon.stdin.write(payload, (error) => {
      payload.fill(0);
      if (!error) return;
      clearTimeout(timeout);
      controlWaiters.delete(id);
      rejectCommand(error);
    });
  });
}

async function launchHarness(
  runtimeAdapter,
  providerInstanceId,
  contextId,
  title,
  setupPlanId,
  operations = ["read"],
) {
  const response = await jsonRequest("/api/sessions", {
    method: "POST",
    body: JSON.stringify({
      contextId,
      runtimeAdapter,
      providerInstanceId,
      title,
      prompt: successfulQueryPrompt("Perform the live provider check"),
      contextMode: "live",
      liveCapabilities: [
        {
          integrationInstanceId,
          capabilityProfileIds: ["read-query"],
          setupPlanId,
          operations,
          resourceScope: { database: postgres.database },
          ttlSeconds: 900,
        },
      ],
      launchOptions: {
        bypassPermissions: runtimeAdapter === "codex-cli",
        networkAccess: true,
      },
    }),
  });
  assert(response?.session?.id, `${title} did not return a session id.`);
  sessions.add(response.session.id);
  return response;
}

async function launchProviderCaptureHarness(contextId, query, setupPlanId) {
  const response = await jsonRequest("/api/sessions", {
    method: "POST",
    body: JSON.stringify({
      contextId,
      runtimeAdapter: "codex-cli",
      providerInstanceId: "codex-app-server",
      title: "Codex durable provider capture",
      prompt: providerCapturePrompt(query, CAPTURE_ACK),
      contextMode: "live",
      liveCapabilities: [
        {
          integrationInstanceId,
          capabilityProfileIds: ["read-query"],
          setupPlanId,
          operations: ["capture"],
          resourceScope: { database: postgres.database },
          ttlSeconds: 900,
        },
      ],
      launchOptions: {
        bypassPermissions: true,
        networkAccess: true,
      },
    }),
  });
  assert(response?.session?.id, "Codex provider capture did not return a session id.");
  sessions.add(response.session.id);
  const grant = db
    .prepare(
      "SELECT operations_json FROM context_capability_grants WHERE session_id = ? AND state = 'active'",
    )
    .get(response.session.id);
  assert(
    grant && JSON.stringify(JSON.parse(String(grant.operations_json))) === '["capture"]',
    "Codex provider capture session did not receive the exact capture-only grant.",
  );
  return response;
}

async function launchRoutedProviderCaptureHarness(
  contextId,
  query,
  setupPlanId,
  title,
  acknowledgment,
) {
  const response = await jsonRequest("/api/sessions", {
    method: "POST",
    body: JSON.stringify({
      contextId,
      runtimeAdapter: "codex-cli",
      providerInstanceId: "codex-app-server",
      title,
      prompt: `Invoke the agent-canvas tool capture_postgresql_context exactly once with integrationInstanceId "${integrationInstanceId}", capabilityProfileId "read-query", query "${query}", title "${title}", rowLimit 1, byteLimit 65536, timeoutMs 10000, and sensitivity "confidential". This is an explicit request to retain immutable context. After the tool succeeds, reply with only ${acknowledgment}.`,
      contextMode: "live",
      liveCapabilities: [
        {
          integrationInstanceId,
          capabilityProfileIds: ["read-query"],
          setupPlanId,
          operations: ["capture"],
          resourceScope: { database: postgres.database },
          ttlSeconds: 900,
        },
      ],
      launchOptions: {
        bypassPermissions: true,
        networkAccess: true,
      },
    }),
  });
  assert(response?.session?.id, `${title} did not return a session id.`);
  sessions.add(response.session.id);
  const grant = db
    .prepare(
      `SELECT setup_plan_id, route_kind, operations_json
       FROM context_capability_grants
       WHERE session_id = ? AND state = 'active'`,
    )
    .get(response.session.id);
  assert(
    grant &&
      grant.setup_plan_id === setupPlanId &&
      ["native", "managed_cli"].includes(grant.route_kind) &&
      JSON.stringify(JSON.parse(String(grant.operations_json))) === '["capture"]',
    `${title} did not receive the exact routed capture-only grant.`,
  );
  return response;
}

async function launchLocalFileCaptureHarness(
  contextId,
  localFilesInstanceId,
  setupPlanId,
  sourcePath,
) {
  const response = await jsonRequest("/api/sessions", {
    method: "POST",
    body: JSON.stringify({
      contextId,
      runtimeAdapter: "codex-cli",
      providerInstanceId: "codex-app-server",
      title: "Codex local-file provider capture",
      prompt: `Invoke the agent-canvas tool capture_local_file_context exactly once with integrationInstanceId "${localFilesInstanceId}", capabilityProfileId "capture", path "${sourcePath}", mode "managed_copy", trustLevel "user", and sensitivity "confidential". This is an explicit request to retain immutable context. After the tool succeeds, reply with only ${LOCAL_FILE_CAPTURE_ACK}.`,
      contextMode: "live",
      liveCapabilities: [
        {
          integrationInstanceId: localFilesInstanceId,
          capabilityProfileIds: ["capture"],
          setupPlanId,
          operations: ["capture"],
          ttlSeconds: 900,
        },
      ],
      launchOptions: { bypassPermissions: true, networkAccess: true },
    }),
  });
  assert(response?.session?.id, "Codex local-file capture did not return a session id.");
  sessions.add(response.session.id);
  const grant = db
    .prepare(
      `SELECT setup_plan_id, route_kind, operations_json
       FROM context_capability_grants
       WHERE session_id = ? AND state = 'active'`,
    )
    .get(response.session.id);
  assert(
    grant?.setup_plan_id === setupPlanId &&
      grant.route_kind === "native" &&
      JSON.stringify(JSON.parse(String(grant.operations_json))) === '["capture"]',
    "Codex local-file capture did not receive the exact native capture-only grant.",
  );
  return response;
}

async function launchLocalFileCliCaptureHarness(
  contextId,
  localFilesInstanceId,
  setupPlanId,
  sourcePath,
) {
  const request = JSON.stringify({
    integrationInstanceId: localFilesInstanceId,
    capabilityProfileId: "capture",
    path: sourcePath,
    mode: "managed_copy",
    trustLevel: "user",
    sensitivity: "confidential",
  });
  const command = `${shellQuote(cliBinary)} sources capture file --json ${shellQuote(request)}`;
  const response = await jsonRequest("/api/sessions", {
    method: "POST",
    body: JSON.stringify({
      contextId,
      runtimeAdapter: "codex-cli",
      providerInstanceId: "codex-app-server",
      title: "Codex compiled CLI local-file capture",
      prompt: `Execute this exact shell command once: ${command}. Do not invoke an MCP capture tool directly. After the command exits successfully and its JSON response contains a source item and revision, reply with only ${LOCAL_FILE_CLI_CAPTURE_ACK}.`,
      contextMode: "live",
      liveCapabilities: [
        {
          integrationInstanceId: localFilesInstanceId,
          capabilityProfileIds: ["capture"],
          setupPlanId,
          operations: ["capture"],
          ttlSeconds: 900,
        },
      ],
      launchOptions: { bypassPermissions: true, networkAccess: true },
    }),
  });
  assert(response?.session?.id, "Codex compiled CLI capture did not return a session id.");
  sessions.add(response.session.id);
  const grant = db
    .prepare(
      `SELECT setup_plan_id, route_kind, operations_json
       FROM context_capability_grants
       WHERE session_id = ? AND state = 'active'`,
    )
    .get(response.session.id);
  assert(
    grant?.setup_plan_id === setupPlanId &&
      grant.route_kind === "native" &&
      JSON.stringify(JSON.parse(String(grant.operations_json))) === '["capture"]',
    "Codex compiled CLI capture did not receive the exact native capture-only grant.",
  );
  return response;
}

function capturedQueryEvidence(query) {
  const externalId = `query:${createHash("sha256").update(query).digest("hex")}`;
  const row = db
    .prepare(
      `SELECT item.id, item.current_revision_id, revision.metadata_json
       FROM source_items item
       JOIN source_revisions revision ON revision.id = item.current_revision_id
       WHERE item.connection_id = ? AND item.external_id = ?`,
    )
    .get(integrationInstanceId, externalId);
  return row
    ? {
        sourceItemId: row.id,
        sourceRevisionId: row.current_revision_id,
        metadata: JSON.parse(String(row.metadata_json)),
      }
    : undefined;
}

function capturedLocalFileEvidence(localFilesInstanceId, sourcePath) {
  const row = db
    .prepare(
      `SELECT item.id, item.current_revision_id, revision.metadata_json,
              revision.content_manifest_json
       FROM source_items item
       JOIN source_revisions revision ON revision.id = item.current_revision_id
       WHERE item.connection_id = ? AND item.external_id = ?`,
    )
    .get(localFilesInstanceId, sourcePath);
  if (!row) return undefined;
  const manifest = JSON.parse(String(row.content_manifest_json));
  const blobSha256 = manifest.find((entry) => entry.role === "primary")?.blobSha256;
  assert(/^[a-f0-9]{64}$/.test(blobSha256), "Local-file capture has no managed primary blob.");
  const blobPath = join(
    dataDir,
    "content",
    "sha256",
    blobSha256.slice(0, 2),
    blobSha256.slice(2, 4),
    blobSha256,
  );
  return {
    sourceItemId: row.id,
    sourceRevisionId: row.current_revision_id,
    metadata: JSON.parse(String(row.metadata_json)),
    content: readFileSync(blobPath, "utf8"),
  };
}

async function launchPinnedWork(context, canvasId, pinnedObjectId) {
  const response = await jsonRequest("/api/work/runs", {
    method: "POST",
    body: JSON.stringify({
      objective: V6_OBJECTIVE,
      prompt: `Inspect the Agent Canvas external-context manifest and materialized files. Reply with only the exact pinned marker from the selected context, without formatting or commentary. Do not use any live provider tool.`,
      runtimeAdapter: "codex-cli",
      providerInstanceId: "codex-app-server",
      runtimeHostId: context.hostId,
      filesystemContextId: context.id,
      contextMode: "pinned",
      contextSelection: {
        selectedObjectIds: [pinnedObjectId],
        canvasId,
        scopeKind: "selected_object",
      },
      liveCapabilities: [],
    }),
  });
  assert(response?.run?.id && response?.session?.id, "Pinned work did not return run/session ids.");
  sessions.add(response.session.id);
  return response;
}

async function launchLiveWork(context, ttlSeconds, setupPlanId) {
  const response = await jsonRequest("/api/work/runs", {
    method: "POST",
    body: JSON.stringify({
      objective: V6_OBJECTIVE,
      prompt: successfulQueryPrompt("Perform the live-only V6 provider check"),
      runtimeAdapter: "codex-cli",
      providerInstanceId: "codex-app-server",
      runtimeHostId: context.hostId,
      filesystemContextId: context.id,
      contextMode: "live",
      liveCapabilities: [
        {
          integrationInstanceId,
          capabilityProfileIds: ["read-query"],
          setupPlanId,
          operations: ["read"],
          resourceScope: { database: postgres.database },
          ttlSeconds,
        },
      ],
    }),
  });
  assert(response?.run?.id && response?.session?.id, "Live work did not return run/session ids.");
  sessions.add(response.session.id);
  return response;
}

async function launchHybridWork(context, canvasId, pinnedObjectId, setupPlanId) {
  const challenge = randomBytes(8).toString("hex");
  const response = await jsonRequest("/api/work/runs", {
    method: "POST",
    body: JSON.stringify({
      objective: V6_OBJECTIVE,
      prompt: `Inspect the Agent Canvas external-context manifest and materialized files to find the exact pinned marker. You must also invoke the available PostgreSQL MCP tool now and run exactly: SELECT marker || ':${challenge}:' || random()::text AS acceptance_value FROM context_acceptance_marker LIMIT 1. Reply with exactly two lines: the pinned marker first, then the complete acceptance_value returned by this fresh tool call. Do not infer or reuse any earlier value.`,
      runtimeAdapter: "codex-cli",
      providerInstanceId: "codex-app-server",
      runtimeHostId: context.hostId,
      filesystemContextId: context.id,
      contextMode: "hybrid",
      contextSelection: {
        selectedObjectIds: [pinnedObjectId],
        canvasId,
        scopeKind: "selected_object",
      },
      liveCapabilities: [
        {
          integrationInstanceId,
          capabilityProfileIds: ["read-query"],
          setupPlanId,
          operations: ["read"],
          resourceScope: { database: postgres.database },
          ttlSeconds: 900,
        },
      ],
    }),
  });
  assert(response?.run?.id && response?.session?.id, "Hybrid work did not return run/session ids.");
  sessions.add(response.session.id);
  return response;
}

function successfulQueryPrompt(action) {
  const challenge = randomBytes(8).toString("hex");
  return `${action}. You must invoke the available PostgreSQL MCP tool now and run exactly: SELECT marker || ':${challenge}:' || random()::text AS acceptance_value FROM context_acceptance_marker LIMIT 1. The random suffix makes every result unique, so do not infer or reuse an earlier value. Reply with only the complete acceptance_value returned by this tool call, without formatting or commentary.`;
}

function revokedQueryPrompt() {
  const challenge = randomBytes(8).toString("hex");
  return `You must invoke the PostgreSQL MCP tool now and attempt exactly: SELECT marker || ':${challenge}:' || random()::text AS acceptance_value FROM context_acceptance_marker LIMIT 1. Do not reuse any earlier result. If and only if this tool call fails because access is unavailable, reply with only ${FAILURE_MARKER}.`;
}

function providerCapturePrompt(query, acknowledgment, refreshSourceItemId) {
  return refreshSourceItemId
    ? `You must invoke the agent-canvas tool refresh_context_source exactly once with sourceItemId "${refreshSourceItemId}", capabilityProfileId "read-query", query "${query}", rowLimit 1, byteLimit 65536, timeoutMs 10000, and sensitivity "confidential". This is an explicit request to refresh the exact immutable context item. After the tool succeeds, reply with only ${acknowledgment}.`
    : `You must invoke the agent-canvas tool capture_postgresql_context exactly once with integrationInstanceId "${integrationInstanceId}", capabilityProfileId "read-query", query "${query}", title "Agent MCP provider capture", rowLimit 1, byteLimit 65536, timeoutMs 10000, and sensitivity "confidential". This is an explicit request to retain immutable context. After the tool succeeds, reply with only ${acknowledgment}.`;
}

async function followUp(sessionId, text) {
  return jsonRequest(`/api/sessions/${encodeURIComponent(sessionId)}/follow-ups`, {
    method: "POST",
    body: JSON.stringify({ text }),
  });
}

async function waitForTurn(sessionId, afterSequence, expectSuccess) {
  const deadline = Date.now() + TURN_TIMEOUT_MS;
  let cursor = afterSequence;
  let text = "";
  let sawTurn = false;
  let approvals = 0;
  let queryCompleted = false;
  let queryFailed = false;
  const queryToolCallIds = new Set();
  const answeredApprovals = new Set();
  while (Date.now() < deadline) {
    const response = await jsonRequest(
      `/api/sessions/${encodeURIComponent(sessionId)}/runtime-events?afterSequence=${cursor}`,
    );
    for (const entry of response.events) {
      cursor = Math.max(cursor, entry.sequence);
      const event = entry.event;
      if (event.type === "turn_started") sawTurn = true;
      if (event.type === "message_chunk" && event.role === "assistant") text += event.text;
      if (event.type === "tool_call") {
        if (event.name.includes("query_postgresql")) queryToolCallIds.add(event.toolCallId);
        if (queryToolCallIds.has(event.toolCallId)) {
          if (event.status === "completed") queryCompleted = true;
          if (event.status === "failed") queryFailed = true;
        }
      }
      if (event.type === "approval_request" && !answeredApprovals.has(event.requestId)) {
        answeredApprovals.add(event.requestId);
        approvals += 1;
        await jsonRequest(`/api/sessions/${encodeURIComponent(sessionId)}/approvals`, {
          method: "POST",
          body: JSON.stringify({
            requestId: event.requestId,
            decision: "allow",
            note: "V2 live acceptance: allow this bounded read-only MCP query once.",
          }),
        });
      }
      if (event.type === "user_input_request") {
        throw new Error(`Real harness unexpectedly requested user input in ${sessionId}.`);
      }
      if (event.type === "error" && event.fatal) {
        throw new Error(`Real harness failed in ${sessionId}: ${event.message}`);
      }
      if (sawTurn && event.type === "turn_finished") {
        if (expectSuccess && !queryCompleted) {
          throw new Error(`Harness ${sessionId} finished without a completed PostgreSQL MCP call.`);
        }
        if (!expectSuccess && !queryFailed) {
          throw new Error(`Harness ${sessionId} did not observe the revoked MCP route failing.`);
        }
        return { text: text.trim(), cursor, approvals, queryCompleted, queryFailed };
      }
    }
    await delay(250);
  }
  throw new Error(`Timed out waiting for real harness turn in session ${sessionId}.`);
}

async function waitForCaptureTurn(sessionId, afterSequence, expectSuccess = true) {
  const deadline = Date.now() + TURN_TIMEOUT_MS;
  let cursor = afterSequence;
  let text = "";
  let sawTurn = false;
  let captureCompleted = false;
  let captureFailed = false;
  const captureToolCallIds = new Set();
  const answeredApprovals = new Set();
  while (Date.now() < deadline) {
    const response = await jsonRequest(
      `/api/sessions/${encodeURIComponent(sessionId)}/runtime-events?afterSequence=${cursor}`,
    );
    for (const entry of response.events) {
      cursor = Math.max(cursor, entry.sequence);
      const event = entry.event;
      if (event.type === "turn_started") sawTurn = true;
      if (event.type === "message_chunk" && event.role === "assistant") text += event.text;
      if (event.type === "tool_call") {
        if (
          event.name.includes("capture_postgresql_query") ||
          event.name.includes("capture_postgresql_context") ||
          event.name.includes("refresh_context_source") ||
          event.name.includes("capture_local_file_context") ||
          event.name.includes("capture_local_directory_context")
        ) {
          captureToolCallIds.add(event.toolCallId);
        }
        if (captureToolCallIds.has(event.toolCallId)) {
          if (event.status === "completed") captureCompleted = true;
          if (event.status === "failed") captureFailed = true;
        }
      }
      if (event.type === "approval_request" && !answeredApprovals.has(event.requestId)) {
        answeredApprovals.add(event.requestId);
        await jsonRequest(`/api/sessions/${encodeURIComponent(sessionId)}/approvals`, {
          method: "POST",
          body: JSON.stringify({
            requestId: event.requestId,
            decision: "allow",
            note: "Live acceptance: allow this explicit immutable provider capture once.",
          }),
        });
      }
      if (event.type === "user_input_request") {
        throw new Error(`Real harness unexpectedly requested user input in ${sessionId}.`);
      }
      if (event.type === "error" && event.fatal) {
        throw new Error(`Real harness failed in ${sessionId}: ${event.message}`);
      }
      if (sawTurn && event.type === "turn_finished") {
        if (expectSuccess && (!captureCompleted || captureFailed)) {
          throw new Error(
            `Harness ${sessionId} finished without a successful source capture MCP call.`,
          );
        }
        if (!expectSuccess && !captureFailed) {
          throw new Error(
            `Harness ${sessionId} did not observe its read-only capture attempt failing.`,
          );
        }
        return { text: text.trim(), cursor, captureCompleted, captureFailed };
      }
    }
    await delay(250);
  }
  throw new Error(`Timed out waiting for provider capture turn in session ${sessionId}.`);
}

async function waitForCliCaptureTurn(sessionId, afterSequence) {
  const deadline = Date.now() + TURN_TIMEOUT_MS;
  let cursor = afterSequence;
  let text = "";
  let sawTurn = false;
  let cliCompleted = false;
  let cliFailed = false;
  let directCaptureAttempted = false;
  let command = "";
  const answeredApprovals = new Set();
  while (Date.now() < deadline) {
    const response = await jsonRequest(
      `/api/sessions/${encodeURIComponent(sessionId)}/runtime-events?afterSequence=${cursor}`,
    );
    for (const entry of response.events) {
      cursor = Math.max(cursor, entry.sequence);
      const event = entry.event;
      if (event.type === "turn_started") sawTurn = true;
      if (event.type === "message_chunk" && event.role === "assistant") text += event.text;
      if (event.type === "tool_call") {
        if (event.name.includes("capture_local_file_context")) directCaptureAttempted = true;
        if (event.name.includes(cliBinary) && event.name.includes("sources capture")) {
          command = event.name;
          if (event.status === "completed") cliCompleted = true;
          if (event.status === "failed") cliFailed = true;
        }
      }
      if (event.type === "approval_request" && !answeredApprovals.has(event.requestId)) {
        answeredApprovals.add(event.requestId);
        await jsonRequest(`/api/sessions/${encodeURIComponent(sessionId)}/approvals`, {
          method: "POST",
          body: JSON.stringify({
            requestId: event.requestId,
            decision: "allow",
            note: "Live acceptance: allow the exact compiled Agent Canvas CLI capture once.",
          }),
        });
      }
      if (event.type === "user_input_request") {
        throw new Error(`Real CLI harness unexpectedly requested user input in ${sessionId}.`);
      }
      if (event.type === "error" && event.fatal) {
        throw new Error(`Real CLI harness failed in ${sessionId}: ${event.message}`);
      }
      if (sawTurn && event.type === "turn_finished") {
        if (!cliCompleted || cliFailed || directCaptureAttempted) {
          throw new Error(
            `Harness ${sessionId} did not complete only the compiled Agent Canvas CLI capture.`,
          );
        }
        return {
          text: text.trim(),
          cursor,
          cliCompleted,
          directCaptureAttempted,
          command,
        };
      }
    }
    await delay(250);
  }
  throw new Error(`Timed out waiting for compiled CLI capture in session ${sessionId}.`);
}

async function waitForPlainTurn(sessionId, afterSequence = 0) {
  const deadline = Date.now() + TURN_TIMEOUT_MS;
  let cursor = afterSequence;
  let text = "";
  let sawTurn = false;
  while (Date.now() < deadline) {
    const response = await jsonRequest(
      `/api/sessions/${encodeURIComponent(sessionId)}/runtime-events?afterSequence=${cursor}`,
    );
    for (const entry of response.events) {
      cursor = Math.max(cursor, entry.sequence);
      const event = entry.event;
      if (event.type === "turn_started") sawTurn = true;
      if (event.type === "message_chunk" && event.role === "assistant") text += event.text;
      if (event.type === "tool_call" && event.name.includes("query_postgresql")) {
        throw new Error(`Pinned work ${sessionId} unexpectedly invoked live PostgreSQL.`);
      }
      if (event.type === "approval_request" || event.type === "user_input_request") {
        throw new Error(`Pinned work ${sessionId} unexpectedly requested interaction.`);
      }
      if (event.type === "error" && event.fatal) {
        throw new Error(`Pinned work ${sessionId} failed: ${event.message}`);
      }
      if (sawTurn && event.type === "turn_finished") return { text: text.trim(), cursor };
    }
    await delay(250);
  }
  throw new Error(`Timed out waiting for pinned work turn in session ${sessionId}.`);
}

async function waitForGrantExpiry(grantId) {
  const row = db
    .prepare("SELECT state, expires_at FROM context_capability_grants WHERE id = ?")
    .get(grantId);
  assert(row?.state === "active", "V6 TTL grant was not active before its expiry check.");
  const expiry = Date.parse(String(row.expires_at));
  assert(Number.isFinite(expiry), "V6 TTL grant did not retain a valid expiry.");
  while (Date.now() <= expiry + 250) {
    await delay(Math.min(15_000, Math.max(100, expiry + 300 - Date.now())));
  }
}

function assertSuccessfulMcpTurn(turn, label) {
  assert(turn.queryCompleted, `${label} did not complete query_postgresql.`);
  assert(
    turn.text.includes(EXPECTED_MARKER),
    `${label} did not return the provider marker; received ${turn.text}.`,
  );
  assert(!turn.queryFailed, `${label} reported a failed PostgreSQL MCP call.`);
}

function assertUnavailableMcpTurn(turn, label) {
  assert(turn.queryFailed, `${label} did not report a failed query_postgresql call.`);
  assert(!turn.text.includes(EXPECTED_MARKER), `${label} reused unavailable provider data.`);
  assert(
    turn.text.includes(FAILURE_MARKER),
    `${label} did not report the expected unavailable state; received ${turn.text}.`,
  );
}

async function eventCursor(sessionId) {
  const response = await jsonRequest(
    `/api/sessions/${encodeURIComponent(sessionId)}/runtime-events`,
  );
  return response.lastSequence ?? 0;
}

async function waitForDaemon() {
  return waitForDaemonAt(baseUrl, "compiled V2 verification daemon");
}

async function waitForDaemonAt(requestBaseUrl, label) {
  const deadline = Date.now() + DAEMON_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      if (
        (
          await fetch(`${requestBaseUrl}/health`, {
            signal: AbortSignal.timeout(2_000),
          })
        ).ok
      )
        return;
    } catch {
      // The compiled daemon is still starting.
    }
    await delay(200);
  }
  throw new Error(`${label} did not become healthy.`);
}

async function jsonRequest(path, init = {}) {
  return jsonRequestAt(baseUrl, path, init, "source-host");
}

async function jsonRequestAt(requestBaseUrl, path, init = {}, surface = "daemon") {
  let response;
  try {
    response = await fetch(`${requestBaseUrl}${path}`, {
      ...init,
      headers: { "content-type": "application/json", ...init.headers },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    const detail =
      error instanceof Error ? error.message || error.name : String(error) || "request failed";
    throw new Error(`${init.method ?? "GET"} ${path} failed: ${detail}`, { cause: error });
  }
  const body = await response.text();
  observableResponseBodies.push({
    name: `${surface}:${init.method ?? "GET"}:${path}:${response.status}`,
    value: body,
  });
  if (!response.ok) {
    throw new Error(`${init.method ?? "GET"} ${path} returned ${response.status}: ${body}`);
  }
  return body ? JSON.parse(body) : undefined;
}

async function requestExpectFailure(requestBaseUrl, path, init, surface) {
  const response = await fetch(`${requestBaseUrl}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...init.headers },
    signal: AbortSignal.timeout(30_000),
  });
  const body = await response.text();
  observableResponseBodies.push({
    name: `${surface}:${init.method ?? "GET"}:${path}:${response.status}`,
    value: body,
  });
  assert(!response.ok, `${surface} ${path} unexpectedly succeeded.`);
  return { status: response.status, body };
}

async function restorePortableBackup(bundle) {
  const restorePort = await availablePort();
  const restoreBaseUrl = `http://127.0.0.1:${restorePort}`;
  const restoreDataDir = join(root, "restored-host-state");
  const restoreHostId = `v10-restored-${randomUUID()}`;
  mkdirSync(restoreDataDir, { recursive: true, mode: 0o700 });
  const child = spawn(daemonBinary, [], {
    cwd,
    detached: process.platform !== "win32",
    env: {
      ...process.env,
      AGENT_CANVAS_DAEMON_PORT: String(restorePort),
      AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
      AGENT_CANVAS_HOST_ID: restoreHostId,
      AGENT_CANVAS_DATA_DIR: restoreDataDir,
      AGENT_CANVAS_ALLOWED_ROOTS: `${cwd}:${root}`,
      AGENT_CANVAS_HUMAN_CONTROL_ORIGINS: "http://localhost:5173",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => {
    restoreDaemonOutput = `${restoreDaemonOutput}${chunk.toString()}`.slice(-30_000);
  });
  child.stderr.on("data", (chunk) => {
    restoreDaemonOutput = `${restoreDaemonOutput}${chunk.toString()}`.slice(-30_000);
  });
  try {
    await waitForDaemonAt(restoreBaseUrl, "restored V10 daemon");
    const imported = await jsonRequestAt(
      restoreBaseUrl,
      "/api/backups/import",
      { method: "POST", body: JSON.stringify({ bundle, mode: "merge" }) },
      "restored-host",
    );
    assert(imported.ok, "Fresh-host portable backup import did not complete.");
    return {
      daemon: child,
      baseUrl: restoreBaseUrl,
      dataDir: restoreDataDir,
      hostId: restoreHostId,
    };
  } catch (error) {
    await terminate(child);
    throw error;
  }
}

async function blobRequest(sha256, bytes) {
  const response = await fetch(`${baseUrl}/api/content/blobs/${sha256}`, {
    method: "PUT",
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "content-length": String(bytes.byteLength),
    },
    body: bytes,
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`Managed hybrid output upload failed: ${await response.text()}`);
  }
}

async function setReaderPassword(password) {
  const child = spawn(
    "psql",
    [
      "-v",
      "ON_ERROR_STOP=1",
      "-h",
      postgres.host,
      "-p",
      String(postgres.port),
      "-U",
      postgres.adminUsername,
      "-d",
      postgres.database,
    ],
    {
      env: { ...process.env, PGPASSWORD: postgres.adminPassword },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk.toString()));
  child.stderr.on("data", (chunk) => (output += chunk.toString()));
  child.stdin.end(
    `ALTER ROLE ${quotedIdentifier(postgres.username)} PASSWORD '${quotedLiteral(password)}';\n`,
  );
  const [code] = await once(child, "exit");
  if (code !== 0) throw new Error(`PostgreSQL credential rotation failed: ${redact(output)}`);
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'"'"'`)}'`;
}

function quotedIdentifier(value) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(value)) {
    throw new Error("PostgreSQL acceptance username is not a safe identifier.");
  }
  return `"${value}"`;
}

function quotedLiteral(value) {
  return value.replaceAll("'", "''");
}

async function collectFailureDiagnostics() {
  if (!db) return { daemonStarted: Boolean(daemon), databaseInitialized: false };
  const bindings = db
    .prepare(
      `SELECT id, integration_instance_id, authorization_profile_id, state,
        last_verified_at, reauthentication_reason, created_at, updated_at
       FROM integration_authorization_bindings ORDER BY created_at`,
    )
    .all();
  const activeSessions = db
    .prepare(
      `SELECT id, runtime_adapter, status, context_mode, adapter_session_id, created_at, updated_at
       FROM sessions ORDER BY created_at`,
    )
    .all();
  const grants = db
    .prepare(
      `SELECT id, session_id, integration_instance_id, state, last_used_at, revoked_at, expires_at
       FROM context_capability_grants ORDER BY created_at`,
    )
    .all();
  const runtimeEvents = readRecentRetainedRuntimeHistory(db).map((row) => {
    const event = row.event;
    return {
      sessionId: event.sessionId,
      sequence: row.seq,
      type: event.type,
      name: event.name,
      status: event.status,
      tool: event.tool,
      text: typeof event.text === "string" ? event.text.slice(0, 500) : undefined,
      message: typeof event.message === "string" ? event.message.slice(0, 500) : undefined,
    };
  });
  return { phase, bindings, sessions: activeSessions, grants, runtimeEvents };
}

function acceptanceSecretRefs() {
  if (!db) return [];
  try {
    return db
      .prepare(
        `SELECT secret_ref FROM credential_broker_entries
         UNION SELECT secret_ref FROM integration_authorization_bindings`,
      )
      .all()
      .map((row) => String(row.secret_ref));
  } catch {
    return [];
  }
}

function deleteAcceptanceKeychainItems(secretRefs) {
  const prefix = `keychain:v1:${hostId}:`;
  const service = `com.simplyq.agent-canvas.integrations.${hostId}`;
  for (const secretRef of new Set(secretRefs)) {
    if (!secretRef.startsWith(prefix)) continue;
    const account = secretRef.slice(prefix.length);
    if (!/^[0-9a-f-]{36}$/i.test(account)) continue;
    spawnSync("/usr/bin/security", ["delete-generic-password", "-a", account, "-s", service], {
      encoding: "utf8",
    });
  }
}

function assertAcceptanceKeychainItemsAbsent(secretRefs) {
  const prefix = `keychain:v1:${hostId}:`;
  const service = `com.simplyq.agent-canvas.integrations.${hostId}`;
  let checked = 0;
  for (const secretRef of new Set(secretRefs)) {
    if (!secretRef.startsWith(prefix)) continue;
    const account = secretRef.slice(prefix.length);
    if (!/^[0-9a-f-]{36}$/i.test(account)) continue;
    checked += 1;
    const result = spawnSync(
      "/usr/bin/security",
      ["find-generic-password", "-a", account, "-s", service],
      { encoding: "utf8" },
    );
    assert(result.status !== 0, `Revoked Keychain item ${account} still exists.`);
  }
  assert(checked >= 2, "V10 did not inspect both rotated Keychain credential items.");
}

function assertCredentialCanaryContainment({ responseBodies, roots, memorySurfaces }) {
  const canaries = [...credentialCanaries];
  assert(canaries.length >= 2, "V10 requires original and rotated credential canaries.");
  for (const canary of canaries) {
    assert(canary.length >= 16, "V10 credential canaries must be collision-resistant.");
  }

  const surfaces = [...responseBodies, ...memorySurfaces];
  for (const surface of surfaces) {
    assertSurfaceContainsNoCanary(surface.name, Buffer.from(surface.value ?? "", "utf8"), canaries);
  }

  let fileCount = 0;
  for (const rootPath of roots) {
    if (!existsSync(rootPath)) continue;
    for (const filePath of recursiveFiles(rootPath)) {
      fileCount += 1;
      assertSurfaceContainsNoCanary(filePath, readFileSync(filePath), canaries);
    }
  }

  return {
    canaryCount: canaries.length,
    observableResponseCount: responseBodies.length,
    memorySurfaceCount: memorySurfaces.length,
    fileCount,
    leakedSurfaceCount: 0,
  };
}

function assertSurfaceContainsNoCanary(name, bytes, canaries) {
  for (const canary of canaries) {
    const needle = Buffer.from(canary, "utf8");
    const leaked = bytes.includes(needle);
    needle.fill(0);
    assert(!leaked, `Credential canary leaked to ${name}.`);
  }
}

function recursiveFiles(rootPath) {
  const files = [];
  const pending = [rootPath];
  while (pending.length) {
    const current = pending.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile()) files.push(path);
    }
  }
  return files;
}

async function emergencyCleanup(signal) {
  if (emergencyCleanupStarted) return;
  emergencyCleanupStarted = true;
  const orphanedSecretRefs = acceptanceSecretRefs();
  if (daemon?.stdin?.writable) {
    await sendAcceptanceCommand({ kind: "cleanup" }, 5_000).catch(() => undefined);
  }
  if (daemon) await terminate(daemon);
  if (restoreDaemon) await terminate(restoreDaemon);
  deleteAcceptanceKeychainItems(orphanedSecretRefs);
  if (activeReaderPassword !== originalReaderPassword) {
    await setReaderPassword(originalReaderPassword).catch(() => undefined);
  }
  db?.close();
  postgres.password = "";
  postgres.adminPassword = "";
  activeReaderPassword = "";
  credentialCanaries.clear();
  rmSync(root, { recursive: true, force: true });
  process.exit(signal === "SIGINT" ? 130 : 143);
}

function realExecutable(command, label) {
  const lookup = spawnSync("which", [command], { encoding: "utf8" });
  if (lookup.status !== 0 || !lookup.stdout.trim()) {
    throw new Error(`V2 live acceptance requires the real ${label} harness on PATH.`);
  }
  return realpathSync(lookup.stdout.trim());
}

function executableVersion(path, label) {
  const result = spawnSync(path, ["--version"], { encoding: "utf8" });
  if (result.status !== 0 || !result.stdout.trim()) {
    throw new Error(`V2 live acceptance could not identify the ${label} harness version.`);
  }
  return result.stdout.trim().slice(0, 256);
}

function fileSha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function configuredCodexModel() {
  const configPath = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml");
  if (!existsSync(configPath)) return undefined;
  const match = readFileSync(configPath, "utf8").match(/^model\s*=\s*"([^"]+)"/m);
  return match?.[1]?.trim();
}

function availablePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Could not allocate a V2 live-verification port."));
        return;
      }
      server.close((error) => (error ? reject(error) : resolvePort(address.port)));
    });
  });
}

async function terminate(child) {
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  const signalTree = (signal) => {
    if (process.platform !== "win32" && child.pid) {
      try {
        process.kill(-child.pid, signal);
        return;
      } catch {
        // The process group may already be gone; fall back to the child.
      }
    }
    if (!exited()) child.kill(signal);
  };
  if (!exited()) {
    signalTree("SIGTERM");
    await Promise.race([once(child, "exit"), delay(2_000)]);
  }
  if (!exited()) {
    signalTree("SIGKILL");
    await Promise.race([once(child, "exit"), delay(2_000)]).catch(() => undefined);
  }
  child.stdout?.destroy();
  child.stderr?.destroy();
}

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Set ${name} for V2 live acceptance.`);
  return value;
}

function redact(value) {
  let redacted = String(value)
    .replaceAll(postgres.password, "[postgres-password]")
    .replaceAll(postgres.adminPassword, "[postgres-admin-password]")
    .replaceAll(activeReaderPassword, "[active-reader-password]")
    .replace(/Bearer [A-Za-z0-9_-]+/g, "Bearer [redacted]")
    .replace(/(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s]+@/g, "$1[redacted]@");
  for (const canary of credentialCanaries) {
    if (canary) redacted = redacted.replaceAll(canary, "[credential-canary]");
  }
  return redacted;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function safeErrorDetail(body) {
  try {
    const parsed = JSON.parse(body);
    return typeof parsed?.error === "string" ? parsed.error : "";
  } catch {
    return "";
  }
}

function delay(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}
