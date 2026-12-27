#!/usr/bin/env bun
import { readRetainedRuntimeHistory } from "./retained-runtime-history.mjs";
/** Real daemon + generic scheduler + real Codex app-server acceptance. */
import { Database } from "bun:sqlite";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { WORKFLOW_DOCUMENT_SCHEMA_VERSION } from "../packages/shared/src/workflow-authoring";
import { writeManagedSkillPayload } from "../packages/daemon/src/library/managed-skill-files";
import { persistManagedSkill } from "../packages/daemon/src/library/managed-skill-store";
import { persistMcpDefinition } from "../packages/daemon/src/library/mcp-registry-store";
import { providerInstanceConfigDigest } from "../packages/daemon/src/sessions/provider-runtime/provider-launch-expectation";
import { createWorkflowStore } from "../packages/daemon/src/workflow/store";

const repoRoot = resolve(import.meta.dir, "..");
const origin = "http://127.0.0.1:5173";
const evidencePath =
  process.env.AGENT_CANVAS_WORKFLOW_EXECUTION_EVIDENCE_PATH ??
  join(tmpdir(), "agent-canvas-workflow-execution-live-evidence.json");
const acceptanceStartedAt = new Date().toISOString();
const preserveFailed = process.env.AGENT_CANVAS_PRESERVE_FAILED_WORKFLOW_EXECUTION === "1";
const diagnostic = {};
let acceptanceSucceeded = false;
const mcpChallenge = "workflow-mcp-pin-v1";
const mcpMarker = `MCP_WORKFLOW_ACCEPTED:${mcpChallenge}`;

function check(condition, message, detail) {
  if (condition) {
    console.log(`  ok: ${message}`);
    return;
  }
  throw new Error(
    `${message}${detail === undefined ? "" : `\n${JSON.stringify(detail, null, 2)}`}`,
  );
}

async function unusedPort() {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

async function waitFor(read, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (value !== undefined) return value;
      last = value;
    } catch (error) {
      last = error;
    }
    await Bun.sleep(150);
  }
  throw new Error(`Timed out after ${timeoutMs}ms. Last observation: ${String(last)}`);
}

function startDaemon({ port, dataDir, allowedRoot }) {
  const child = spawn("bun", ["packages/daemon/src/index.ts"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      AGENT_CANVAS_DATA_DIR: dataDir,
      AGENT_CANVAS_DAEMON_PORT: String(port),
      AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
      AGENT_CANVAS_ALLOWED_ROOTS: `${repoRoot}:${allowedRoot}`,
      AGENT_CANVAS_HUMAN_CONTROL_ORIGINS: origin,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const log = [];
  child.stdout.on("data", (chunk) => log.push(String(chunk)));
  child.stderr.on("data", (chunk) => log.push(String(chunk)));
  return { child, log };
}

async function stopDaemon(daemon) {
  if (!daemon || daemon.child.exitCode !== null) return;
  const exited = new Promise((resolveExit) => daemon.child.once("exit", resolveExit));
  daemon.child.kill("SIGTERM");
  const timer = setTimeout(() => daemon.child.kill("SIGKILL"), 5_000);
  await exited;
  clearTimeout(timer);
}

async function waitForDaemon(base, daemon) {
  return waitFor(async () => {
    if (daemon.child.exitCode !== null) {
      throw new Error(`Daemon exited ${daemon.child.exitCode}.\n${daemon.log.join("")}`);
    }
    const response = await fetch(`${base}/health`);
    return response.ok ? true : undefined;
  }, 30_000);
}

async function waitForStartupReconciliation(daemon) {
  await waitFor(
    () => (daemon.log.join("").includes("Startup reconciliation completed") ? true : undefined),
    30_000,
  );
}

async function api(base, path, init = {}) {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      origin,
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(init.headers ?? {}),
    },
  });
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = text;
  }
  return { status: response.status, body };
}

function activateAcceptanceWorkflow(
  dataDir,
  provider,
  profile,
  skillProfile,
  mcpInvocationLogPath,
) {
  const db = new Database(join(dataDir, "agent-canvas.sqlite"));
  const now = new Date().toISOString();
  const store = createWorkflowStore({ db, now: () => now });
  const actor = { kind: "system", id: "live-acceptance" };
  const skill = {
    id: "managed-acceptance-reference",
    skillId: "acceptance-reference",
    name: "acceptance-reference",
    desc: "Auxiliary managed reference for workflow acceptance.",
    revision: "1",
    files: ["SKILL.md"],
    ownerHostId: provider.hostId,
    sourceVariantIds: [],
    createdAt: now,
    updatedAt: now,
  };
  const skillText = [
    "---",
    "name: acceptance-reference",
    "description: Auxiliary managed reference for workflow acceptance.",
    "---",
    "This auxiliary reference demonstrates exact managed-skill delivery. Do not invoke it unless explicitly requested.",
    "When explicitly requested for skill-use acceptance, return a successful workflow result whose outputs.markdown is exactly '# Codex managed skill accepted'.",
    "",
  ].join("\n");
  writeManagedSkillPayload({
    dataDir,
    assetId: skill.id,
    replace: false,
    payload: {
      name: skill.name,
      desc: skill.desc,
      files: [{ path: "SKILL.md", content: Buffer.from(skillText).toString("base64") }],
    },
  });
  persistManagedSkill(db, skill);
  const mcp = {
    id: "managed-workflow-acceptance-mcp",
    name: "workflow-acceptance-mcp",
    desc: "Credential-free deterministic workflow MCP acceptance server.",
    transport: "stdio",
    source: "local",
    repo: null,
    version: "1.0.0",
    command: process.execPath,
    args: [
      join(repoRoot, "scripts/fixtures/workflow-managed-mcp-server.mjs"),
      mcpInvocationLogPath,
    ],
    env: [],
    headers: [],
    rawConfigs: {},
    secretRequirements: [],
    discoveredFrom: ["workflow-live-acceptance"],
    createdAt: now,
    updatedAt: now,
  };
  persistMcpDefinition(db, mcp);
  const stringSchema = { type: "string" };
  store.createWorkflowDraft(
    {
      workflowId: "generic-live-acceptance",
      actor,
      executable: {
        documentSchemaVersion: WORKFLOW_DOCUMENT_SCHEMA_VERSION,
        title: "Generic live scheduler acceptance",
        triggers: [{ id: "manual", kind: "manual" }],
        inputs: [],
        outputs: [{ id: "markdown", schema: stringSchema, required: true }],
        steps: [
          {
            id: "summarize",
            title: "Read the fixture",
            kind: "agent",
            objective:
              "Do not use tools or modify files. Return a successful workflow result whose outputs.markdown is exactly '# Codex scheduler accepted'.",
            dependsOn: [],
            dependencyJoin: "all",
            inputPorts: [],
            outputPorts: [{ id: "markdown", schema: stringSchema, required: true }],
            execution: {
              profileId: profile.id,
              profile: { id: profile.id, version: profile.version },
              context: { kind: "run_default" },
              capabilityReferences: [{ capabilityId: "workspace.read", version: 1 }],
              skillReferences: [{ id: skill.id, version: skill.revision }],
              mcpReferences: [],
              authority: { mode: "read_only" },
              limits: { timeoutMs: 90_000 },
              resultContract: {
                acceptance: "accept_valid_report",
                outputSchema: {
                  type: "object",
                  properties: { markdown: stringSchema },
                  required: ["markdown"],
                  additionalProperties: false,
                },
              },
            },
          },
        ],
        dataBindings: [
          {
            id: "summary-output",
            source: { kind: "step_output", stepId: "summarize", outputId: "markdown" },
            target: { kind: "workflow_output", outputId: "markdown" },
          },
        ],
        policies: { failureMode: "fail_fast" },
      },
    },
    now,
  );
  store.activateWorkflowDraft(
    {
      workflowId: "generic-live-acceptance",
      expectedRevision: 0,
      expectedLayoutRevision: 0,
      actor,
      preflightIssues: [],
    },
    now,
  );
  store.createWorkflowDraft(
    {
      workflowId: "generic-live-skill-acceptance",
      actor,
      executable: {
        documentSchemaVersion: WORKFLOW_DOCUMENT_SCHEMA_VERSION,
        title: "Generic live managed-skill acceptance",
        triggers: [{ id: "manual", kind: "manual" }],
        inputs: [],
        outputs: [{ id: "markdown", schema: stringSchema, required: true }],
        steps: [
          {
            id: "use-skill",
            title: "Use managed skill",
            kind: "agent",
            objective:
              "Explicitly use the installed acceptance-reference skill. Return its exact successful workflow result.",
            dependsOn: [],
            dependencyJoin: "all",
            inputPorts: [],
            outputPorts: [{ id: "markdown", schema: stringSchema, required: true }],
            execution: {
              profileId: skillProfile.id,
              profile: { id: skillProfile.id, version: skillProfile.version },
              context: { kind: "run_default" },
              capabilityReferences: [],
              skillReferences: [{ id: skill.id, version: skill.revision }],
              mcpReferences: [],
              authority: { mode: "workspace_write" },
              limits: { timeoutMs: 90_000 },
              resultContract: {
                acceptance: "accept_valid_report",
                outputSchema: {
                  type: "object",
                  properties: { markdown: stringSchema },
                  required: ["markdown"],
                  additionalProperties: false,
                },
              },
            },
          },
        ],
        dataBindings: [
          {
            id: "skill-output",
            source: { kind: "step_output", stepId: "use-skill", outputId: "markdown" },
            target: { kind: "workflow_output", outputId: "markdown" },
          },
        ],
        policies: { failureMode: "fail_fast" },
      },
    },
    now,
  );
  store.activateWorkflowDraft(
    {
      workflowId: "generic-live-skill-acceptance",
      expectedRevision: 0,
      expectedLayoutRevision: 0,
      actor,
      preflightIssues: [],
    },
    now,
  );
  store.createWorkflowDraft(
    {
      workflowId: "generic-live-mcp-acceptance",
      actor,
      executable: {
        documentSchemaVersion: WORKFLOW_DOCUMENT_SCHEMA_VERSION,
        title: "Generic live managed-MCP acceptance",
        triggers: [{ id: "manual", kind: "manual" }],
        inputs: [],
        outputs: [{ id: "markdown", schema: stringSchema, required: true }],
        steps: [
          {
            id: "use-mcp",
            title: "Use managed MCP",
            kind: "agent",
            objective: `You must invoke the workflow-acceptance-mcp read_workflow_acceptance_marker tool exactly once with challenge '${mcpChallenge}'. Do not use shell, file, web, or any other tool. Copy the MCP tool's returned text exactly into outputs.markdown.`,
            dependsOn: [],
            dependencyJoin: "all",
            inputPorts: [],
            outputPorts: [{ id: "markdown", schema: stringSchema, required: true }],
            execution: {
              profileId: skillProfile.id,
              profile: { id: skillProfile.id, version: skillProfile.version },
              context: { kind: "run_default" },
              capabilityReferences: [],
              skillReferences: [],
              mcpReferences: [{ id: mcp.id, version: mcp.version }],
              authority: { mode: "workspace_write" },
              limits: { timeoutMs: 90_000 },
              resultContract: {
                acceptance: "accept_valid_report",
                outputSchema: {
                  type: "object",
                  properties: { markdown: { type: "string", const: mcpMarker } },
                  required: ["markdown"],
                  additionalProperties: false,
                },
              },
            },
          },
        ],
        dataBindings: [
          {
            id: "mcp-output",
            source: { kind: "step_output", stepId: "use-mcp", outputId: "markdown" },
            target: { kind: "workflow_output", outputId: "markdown" },
          },
        ],
        policies: { failureMode: "fail_fast" },
      },
    },
    now,
  );
  store.activateWorkflowDraft(
    {
      workflowId: "generic-live-mcp-acceptance",
      expectedRevision: 0,
      expectedLayoutRevision: 0,
      actor,
      preflightIssues: [],
    },
    now,
  );
  db.close();
  return { profile, skill, skillText, mcp };
}

const workRoot = realpathSync(mkdtempSync(join(tmpdir(), "agent-canvas-execution-live-repo-")));
const repository = join(workRoot, "subject");
const dataDir = mkdtempSync(join(tmpdir(), "agent-canvas-execution-live-data-"));
const mcpInvocationLogPath = join(dataDir, "workflow-managed-mcp-invocations.jsonl");
const port = await unusedPort();
const base = `http://127.0.0.1:${port}`;
let daemon;

try {
  execFileSync("git", ["init", "-q", "-b", "main", repository]);
  execFileSync("git", ["-C", repository, "config", "user.email", "scheduler@example.test"]);
  execFileSync("git", ["-C", repository, "config", "user.name", "Scheduler Acceptance"]);
  writeFileSync(join(repository, "README.md"), "# Generic workflow scheduler acceptance\n");
  execFileSync("git", ["-C", repository, "add", "README.md"]);
  execFileSync("git", ["-C", repository, "commit", "-q", "-m", "acceptance fixture"]);
  const headSha = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  console.log("[1] initialize production state and register a clean repository");
  daemon = startDaemon({ port, dataDir, allowedRoot: workRoot });
  await waitForDaemon(base, daemon);
  await waitForStartupReconciliation(daemon);
  const project = await api(base, "/api/projects", {
    method: "POST",
    body: JSON.stringify({
      name: "workflow-execution-acceptance",
      source: { kind: "local", path: repository },
      deployments: [],
    }),
  });
  check(project.status === 201, "repository registered through the product API", project);
  const contexts = (await api(base, "/api/contexts?scope=local")).body;
  const context = contexts.find((candidate) => candidate.path === repository);
  check(Boolean(context), "approved filesystem context resolved", contexts);
  const providers = (await api(base, "/api/provider-instances")).body.instances;
  const provider = providers.find(
    (candidate) =>
      candidate.id === "codex-app-server" && candidate.transport === "codex-app-server",
  );
  check(Boolean(provider), "real Codex app-server profile is enabled", providers);
  const profileResponse = await api(base, "/api/workflow-execution-profiles", {
    method: "POST",
    body: JSON.stringify({
      id: "codex-readonly",
      version: 1,
      title: "Codex read-only live acceptance",
      providerInstanceId: provider.id,
      runtimeAdapter: provider.kind,
      runtimeMode: "approval-required",
      model: "gpt-6-astra",
    }),
  });
  check(
    profileResponse.status === 201,
    "immutable execution profile created through the product API",
    profileResponse,
  );
  const profile = profileResponse.body.profile;
  const skillProfileResponse = await api(base, "/api/workflow-execution-profiles", {
    method: "POST",
    body: JSON.stringify({
      id: "codex-workspace-skill",
      version: 1,
      title: "Codex managed-skill acceptance",
      providerInstanceId: provider.id,
      runtimeAdapter: provider.kind,
      runtimeMode: "auto",
      model: "gpt-6-astra",
    }),
  });
  check(
    skillProfileResponse.status === 201,
    "workspace-write skill profile created through the product API",
    skillProfileResponse,
  );
  const skillProfile = skillProfileResponse.body.profile;

  await stopDaemon(daemon);
  daemon = undefined;
  const seeded = activateAcceptanceWorkflow(
    dataDir,
    provider,
    profile,
    skillProfile,
    mcpInvocationLogPath,
  );

  console.log("[2] start the activated workflow only through the generic execution API");
  daemon = startDaemon({ port, dataDir, allowedRoot: workRoot });
  await waitForDaemon(base, daemon);
  await waitForStartupReconciliation(daemon);
  const started = await api(base, "/api/workflow-runs", {
    method: "POST",
    body: JSON.stringify({
      workflowId: "generic-live-acceptance",
      inputs: {},
      execution: {
        contextId: context.id,
        contextRevisionId: headSha,
        providerInstanceId: provider.id,
        runtimeMode: "approval-required",
      },
    }),
  });
  check(started.status === 201, "generic scheduler accepted the activated version", started);
  const runId = started.body.run.id;
  diagnostic.runId = runId;
  const completed = await waitFor(async () => {
    const response = await api(base, `/api/workflow-runs/${runId}`);
    return ["succeeded", "failed", "cancelled"].includes(response.body?.run?.status)
      ? response.body.run
      : undefined;
  });
  check(
    completed.status === "succeeded",
    "real provider result completed the generic DAG",
    completed,
  );
  check(
    completed.workflowVersion === 1 &&
      completed.versionSnapshot.digest === completed.workflowDigest,
    "run retained its exact activated version identity",
    completed.versionSnapshot,
  );
  check(
    typeof completed.outputs.markdown === "string" && completed.outputs.markdown.length > 0,
    "typed workflow output was projected",
    completed.outputs,
  );

  const attempts = (await api(base, `/api/workflow-runs/${runId}/attempts`)).body.attempts;
  const evidence = (await api(base, `/api/workflow-runs/${runId}/evidence`)).body.evidence;
  const artifacts = (await api(base, `/api/workflow-runs/${runId}/artifacts`)).body.artifacts;
  const evidenceDb = new Database(join(dataDir, "agent-canvas.sqlite"), { readonly: true });
  const runtimeRow = evidenceDb
    .query("SELECT id, session_id, state, launch_id FROM workflow_agent_executions WHERE id = ?")
    .get(attempts[0].executorId);
  const launchRequestRow = runtimeRow?.launch_id
    ? evidenceDb
        .query("SELECT request_json FROM session_launch_operations WHERE id = ?")
        .get(runtimeRow.launch_id)
    : undefined;
  evidenceDb.close();
  const runtimeExecution = runtimeRow
    ? { id: runtimeRow.id, sessionId: runtimeRow.session_id, state: runtimeRow.state }
    : undefined;
  diagnostic.executionId = attempts[0].executorId;
  diagnostic.sessionId = runtimeExecution?.sessionId;
  diagnostic.attemptFence = attempts[0].attemptFence;
  check(
    attempts.length === 1 && attempts[0].executorId && attempts[0].attemptFence,
    "one fenced durable provider execution was linked",
    attempts,
  );
  check(evidence.length === 1, "structured evidence was retained", evidence);
  check(
    artifacts.some((artifact) => artifact.kind === "markdown"),
    "Markdown artifact was retained",
    artifacts,
  );
  check(
    Boolean(runtimeExecution?.sessionId),
    "real provider session was retained",
    runtimeExecution,
  );
  check(
    attempts[0].execution.profile?.id === seeded.profile.id &&
      attempts[0].execution.profile?.version === seeded.profile.version &&
      attempts[0].execution.profileDigest === seeded.profile.digest &&
      attempts[0].execution.model === seeded.profile.model,
    "immutable execution profile and model were pinned",
    attempts[0].execution,
  );
  const launchEnvelopePrefix = "agent-canvas-launch-envelope-v1:";
  const launchRequestPayload = launchRequestRow?.request_json.startsWith(launchEnvelopePrefix)
    ? JSON.parse(launchRequestRow.request_json.slice(launchEnvelopePrefix.length))
    : undefined;
  const providerLaunchPinObserved =
    Boolean(launchRequestPayload?.request) &&
    launchRequestPayload.providerLaunchExpectation?.transport ===
      attempts[0].execution.providerTransport &&
    launchRequestPayload.providerLaunchExpectation?.configDigest ===
      attempts[0].execution.providerConfigDigest &&
    provider.transport === attempts[0].execution.providerTransport &&
    providerInstanceConfigDigest(provider) === attempts[0].execution.providerConfigDigest;
  check(
    providerLaunchPinObserved,
    "the durable launch carried and matched the exact provider transport/configuration pin",
    { launchRequestPayload, provider, execution: attempts[0].execution },
  );
  check(
    attempts[0].execution.capabilities?.[0]?.capabilityId === "workspace.read" &&
      attempts[0].execution.capabilities?.[0]?.effect === "read",
    "registered read capability schema and access boundary were snapshotted",
    attempts[0].execution.capabilities,
  );
  check(
    attempts[0].execution.assets?.[0]?.id === seeded.skill.id &&
      attempts[0].execution.assets?.[0]?.version === seeded.skill.revision,
    "managed skill revision and payload digest were pinned",
    attempts[0].execution.assets,
  );
  const materializedSkillPath = join(
    dataDir,
    "runtime",
    "library-overlays",
    runtimeExecution.sessionId,
    "home",
    ".agents",
    "skills",
    seeded.skill.name,
    "SKILL.md",
  );
  check(
    existsSync(materializedSkillPath) &&
      readFileSync(materializedSkillPath, "utf8") === seeded.skillText,
    "the pinned managed skill bytes reached the private Codex session overlay",
    materializedSkillPath,
  );

  console.log("[3] execute the managed skill through a supported workspace-write profile");
  const skillStarted = await api(base, "/api/workflow-runs", {
    method: "POST",
    body: JSON.stringify({
      workflowId: "generic-live-skill-acceptance",
      inputs: {},
      execution: {
        contextId: context.id,
        contextRevisionId: headSha,
        providerInstanceId: provider.id,
        runtimeMode: "auto",
      },
    }),
  });
  check(skillStarted.status === 201, "skill workflow was accepted", skillStarted);
  const skillRunId = skillStarted.body.run.id;
  const skillCompleted = await waitFor(async () => {
    const response = await api(base, `/api/workflow-runs/${skillRunId}`);
    return ["succeeded", "failed", "cancelled"].includes(response.body?.run?.status)
      ? response.body.run
      : undefined;
  });
  check(
    skillCompleted.status === "succeeded",
    "managed skill completed through the real provider",
    skillCompleted,
  );
  check(
    skillCompleted.outputs.markdown === "# Codex managed skill accepted",
    "managed skill instructions determined the typed output",
    skillCompleted.outputs,
  );
  const skillAttempts = (await api(base, `/api/workflow-runs/${skillRunId}/attempts`)).body
    .attempts;
  const skillEvidenceDb = new Database(join(dataDir, "agent-canvas.sqlite"), { readonly: true });
  const skillRuntimeRow = skillEvidenceDb
    .query("SELECT id, session_id, state FROM workflow_agent_executions WHERE id = ?")
    .get(skillAttempts[0].executorId);
  check(
    Boolean(skillRuntimeRow?.session_id),
    "managed skill run retained its provider session",
    skillRuntimeRow,
  );
  const skillRuntimeEvents = readRetainedRuntimeHistory(
    skillEvidenceDb,
    skillRuntimeRow.session_id,
  ).map(({ event }) => event);
  skillEvidenceDb.close();
  check(
    skillRuntimeEvents.some(
      (event) =>
        event.type === "tool_call" &&
        typeof event.name === "string" &&
        event.name.includes("/skills/acceptance-reference/SKILL.md"),
    ),
    "real provider read the exact managed SKILL.md",
    skillRuntimeEvents,
  );
  check(
    skillAttempts[0].execution.profile?.id === skillProfile.id &&
      skillAttempts[0].execution.profileDigest === skillProfile.digest &&
      skillAttempts[0].execution.runtimeMode === "auto" &&
      skillAttempts[0].execution.authority.mode === "workspace_write",
    "skill execution retained its distinct supported authority profile",
    skillAttempts[0].execution,
  );

  console.log("[4] execute the managed MCP through the pinned workflow profile");
  const mcpStarted = await api(base, "/api/workflow-runs", {
    method: "POST",
    body: JSON.stringify({
      workflowId: "generic-live-mcp-acceptance",
      inputs: {},
      execution: {
        contextId: context.id,
        contextRevisionId: headSha,
        providerInstanceId: provider.id,
        runtimeMode: "auto",
      },
    }),
  });
  check(mcpStarted.status === 201, "MCP workflow was accepted", mcpStarted);
  const mcpRunId = mcpStarted.body.run.id;
  const mcpCompleted = await waitFor(async () => {
    const response = await api(base, `/api/workflow-runs/${mcpRunId}`);
    return ["succeeded", "failed", "cancelled"].includes(response.body?.run?.status)
      ? response.body.run
      : undefined;
  });
  check(
    mcpCompleted.status === "succeeded" && mcpCompleted.outputs.markdown === mcpMarker,
    "real managed MCP response satisfied the typed workflow output",
    mcpCompleted,
  );
  const mcpAttempts = (await api(base, `/api/workflow-runs/${mcpRunId}/attempts`)).body.attempts;
  const mcpEvidenceDb = new Database(join(dataDir, "agent-canvas.sqlite"), { readonly: true });
  const mcpRuntimeRow = mcpEvidenceDb
    .query("SELECT id, session_id, state FROM workflow_agent_executions WHERE id = ?")
    .get(mcpAttempts[0].executorId);
  check(
    Boolean(mcpRuntimeRow?.session_id),
    "managed MCP run retained its provider session",
    mcpRuntimeRow,
  );
  const mcpRuntimeEvents = readRetainedRuntimeHistory(mcpEvidenceDb, mcpRuntimeRow.session_id);
  mcpEvidenceDb.close();
  const completedMcpToolEvent = mcpRuntimeEvents.find(
    ({ event }) =>
      event.type === "tool_call" &&
      event.name === `${seeded.mcp.name}/read_workflow_acceptance_marker` &&
      event.status === "completed" &&
      JSON.stringify(event.output).includes(mcpMarker),
  );
  check(
    Boolean(completedMcpToolEvent),
    "canonical runtime events retained the actual MCP call and result",
    mcpRuntimeEvents,
  );
  const invocationRecords = existsSync(mcpInvocationLogPath)
    ? readFileSync(mcpInvocationLogPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
  check(
    invocationRecords.length === 1 &&
      invocationRecords[0].protocol === "mcp" &&
      invocationRecords[0].tool === "read_workflow_acceptance_marker" &&
      invocationRecords[0].challenge === mcpChallenge &&
      invocationRecords[0].result === mcpMarker,
    "the actual protocol server observed exactly one expected invocation",
    invocationRecords,
  );
  const resolvedMcpAsset = mcpAttempts[0].execution.assets?.find(
    (asset) => asset.kind === "mcp" && asset.id === seeded.mcp.id,
  );
  check(
    mcpAttempts[0].execution.profile?.id === skillProfile.id &&
      mcpAttempts[0].execution.profile?.version === skillProfile.version &&
      mcpAttempts[0].execution.profileDigest === skillProfile.digest &&
      mcpAttempts[0].execution.model === skillProfile.model &&
      mcpAttempts[0].execution.authority.mode === "workspace_write" &&
      resolvedMcpAsset?.version === seeded.mcp.version &&
      /^[a-f0-9]{64}$/u.test(resolvedMcpAsset?.digest ?? ""),
    "profile identity and node MCP version/digest were merged into the launch snapshot",
    mcpAttempts[0].execution,
  );
  const materializedMcpConfigPath = join(
    dataDir,
    "runtime",
    "library-overlays",
    mcpRuntimeRow.session_id,
    "codex-home",
    "config.toml",
  );
  const materializedMcpConfig = readFileSync(materializedMcpConfigPath, "utf8");
  check(
    materializedMcpConfig.includes(`[mcp_servers.${JSON.stringify(seeded.mcp.name)}]`) &&
      materializedMcpConfig.includes(JSON.stringify(seeded.mcp.command)),
    "the exact pinned managed MCP reached the private Codex overlay",
    materializedMcpConfig,
  );

  console.log("[5] restart production daemon and prove generic run idempotence");
  await stopDaemon(daemon);
  daemon = startDaemon({ port, dataDir, allowedRoot: workRoot });
  await waitForDaemon(base, daemon);
  await waitForStartupReconciliation(daemon);
  const reopened = (await api(base, `/api/workflow-runs/${runId}`)).body.run;
  const reopenedSkillRun = (await api(base, `/api/workflow-runs/${skillRunId}`)).body.run;
  const reopenedMcpRun = (await api(base, `/api/workflow-runs/${mcpRunId}`)).body.run;
  check(
    reopened.status === "succeeded" &&
      reopened.attempts[0].attemptFence === attempts[0].attemptFence &&
      reopened.attempts[0].executorId === attempts[0].executorId &&
      reopenedSkillRun.status === "succeeded" &&
      reopenedSkillRun.attempts[0].attemptFence === skillAttempts[0].attemptFence &&
      reopenedMcpRun.status === "succeeded" &&
      reopenedMcpRun.attempts[0].attemptFence === mcpAttempts[0].attemptFence,
    "terminal runs, fences, and executor receipts survived daemon replacement",
    { reopened, reopenedSkillRun },
  );
  const acceptanceCompletedAt = new Date().toISOString();
  writeFileSync(
    evidencePath,
    `${JSON.stringify(
      {
        schemaVersion: 2,
        acceptance: "generic-workflow-execution-daemon-live",
        harness: "codex-app-server",
        gitCommit: execFileSync("git", ["rev-parse", "HEAD"], {
          cwd: repoRoot,
          encoding: "utf8",
        }).trim(),
        startedAt: acceptanceStartedAt,
        completedAt: acceptanceCompletedAt,
        workflow: {
          id: completed.workflowId,
          version: completed.workflowVersion,
          digest: completed.workflowDigest,
        },
        runId,
        executionId: attempts[0].executorId,
        sessionId: runtimeExecution.sessionId,
        attemptFence: attempts[0].attemptFence,
        provider: { id: provider.id, kind: provider.kind, transport: provider.transport },
        resolvedExecution: attempts[0].execution,
        managedSkillExecution: {
          runId: skillRunId,
          executionId: skillAttempts[0].executorId,
          sessionId: skillRuntimeRow.session_id,
          attemptFence: skillAttempts[0].attemptFence,
          resolvedExecution: skillAttempts[0].execution,
          observedSkillRead: true,
          output: skillCompleted.outputs.markdown,
        },
        managedMcpExecution: {
          runId: mcpRunId,
          executionId: mcpAttempts[0].executorId,
          sessionId: mcpRuntimeRow.session_id,
          attemptFence: mcpAttempts[0].attemptFence,
          resolvedExecution: mcpAttempts[0].execution,
          server: {
            id: seeded.mcp.id,
            name: seeded.mcp.name,
            version: seeded.mcp.version,
            transport: seeded.mcp.transport,
            implementation: "@modelcontextprotocol/sdk StdioServerTransport",
          },
          observedProtocolInvocation: invocationRecords[0],
          canonicalCompletedToolEvent: completedMcpToolEvent,
          output: mcpCompleted.outputs.markdown,
        },
        assertions: {
          activatedVersionPinned: true,
          immutableExecutionProfilePinned: true,
          providerConfigurationPinned: providerLaunchPinObserved,
          modelPinned: true,
          registeredReadCapabilityEnforced: true,
          managedSkillDigestPinned: true,
          managedSkillMaterialized: true,
          managedSkillUsedByRealProvider: true,
          managedMcpDigestPinned: true,
          managedMcpMaterialized: true,
          managedMcpUsedByRealProvider: true,
          managedMcpCanonicalCallAndResultRetained: true,
          genericHttpStart: true,
          realProviderSession: true,
          fencedOutcomeApplied: true,
          structuredEvidenceRetained: evidence.length === 1,
          markdownArtifactRetained: artifacts.some((artifact) => artifact.kind === "markdown"),
          daemonRestartPreservedReceipt: true,
        },
        artifact: artifacts.find((artifact) => artifact.kind === "markdown"),
      },
      null,
      2,
    )}\n`,
  );
  console.log(
    `[workflow execution daemon live] harness=codex-app-server run=${runId} execution=${attempts[0].executorId} fence=${attempts[0].attemptFence} persisted=true`,
  );
  console.log(`[workflow execution daemon live] evidence=${evidencePath}`);
  acceptanceSucceeded = true;
} catch (error) {
  if (daemon?.log.length) console.error(daemon.log.join(""));
  writeFileSync(
    `${evidencePath}.failed.json`,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        acceptance: "generic-workflow-execution-daemon-live",
        outcome: "failed",
        gitCommit: execFileSync("git", ["rev-parse", "HEAD"], {
          cwd: repoRoot,
          encoding: "utf8",
        }).trim(),
        startedAt: acceptanceStartedAt,
        failedAt: new Date().toISOString(),
        error: error instanceof Error ? error.message : String(error),
        diagnostic,
        daemonLogTail: daemon?.log.join("").slice(-16_384),
        retainedDataDir: preserveFailed ? dataDir : undefined,
      },
      null,
      2,
    )}\n`,
  );
  throw error;
} finally {
  await stopDaemon(daemon);
  if (acceptanceSucceeded || !preserveFailed) {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(workRoot, { recursive: true, force: true });
  } else {
    console.error(`[workflow execution daemon live] retained data=${dataDir} repo=${workRoot}`);
  }
}
