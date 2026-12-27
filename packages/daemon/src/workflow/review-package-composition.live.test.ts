import { homedir as userHome } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  WORKFLOW_DOCUMENT_SCHEMA_VERSION,
  canonicalWorkflowJson,
  validateWorkflowJsonValue,
  type CanvasNodeRecord,
  type FilesystemContextRecord,
  type ProviderInstanceRecord,
  type ProviderSessionBinding,
  type RuntimeEvent,
  type SessionRecord,
  type StartSessionResponse,
  type WorkflowActionCapabilityDefinition,
  type WorkflowExecutableDocument,
  type WorkflowExecutionRun,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { canonicalRepositoryIdentity } from "../projects/repository-identity";
import { createSessionLaunchManager } from "../sessions/launch-queue";
import { createCodexAppServerProvider } from "../sessions/provider-runtime/codex-app-server/codex-app-server-provider";
import { providerInstanceConfigDigest } from "../sessions/provider-runtime/provider-launch-expectation";
import { createWorkflowActions } from "./actions";
import { createWorkflowAgentRuntime, type WorkflowAgentRuntime } from "./agent-runtime";
import { createWorkflowAgentExecutionStore } from "./agent-runtime-store";
import { createWorkflowExecutionStore } from "./execution-store";
import { WORKFLOW_ACTION_CAPABILITIES } from "./execution-dependencies";
import { createGitHubReviewSnapshotPort } from "./github-review-action-port";
import {
  PULL_REQUEST_SNAPSHOT_V1_SCHEMA,
  REVIEW_ANALYSIS_V1_SCHEMA,
  REVIEW_PACKAGE_V1_SCHEMA,
  type PullRequestSnapshotV1,
  type RepositoryVerificationV1,
  type ReviewAnalysisV1,
  type ReviewPackageV1,
} from "./review-action-contracts";
import { createReviewActionRegistrations } from "./review-actions";
import { createWorkflowScheduler, type WorkflowScheduler } from "./scheduler";
import { createWorkflowStore } from "./store";

const enabled = process.env.AGENT_CANVAS_PR20_PACKAGE_LIVE === "1";
const PR20_BASE_SHA = "b6c2456ceb856083d2c2d35aa8139db34dfa9b41";
const PR20_HEAD_SHA = "dcc75efd4e577e8dedf04a85fc247ff037146f4b";
const REVIEW_DIFF_PATHS = [
  "packages/daemon/src/index.ts",
  "packages/daemon/src/sessions/local-session-start-action.ts",
  "packages/daemon/src/sessions/provider-runtime/claude-sdk/claude-sdk-provider.ts",
  "packages/daemon/src/sessions/provider-runtime/cli-runtime-provider.ts",
  "packages/daemon/src/sessions/provider-runtime/codex-app-server/codex-app-server-provider.ts",
  "packages/daemon/src/sessions/provider-runtime/codex-app-server/codex-session-checkpoint-relocator.ts",
  "packages/daemon/src/sessions/records.ts",
  "packages/daemon/src/sessions/session-identity.ts",
  "packages/shared/src/sessions.ts",
  "scripts/verify-supervisor-model-live.mjs",
] as const;
const REVIEW_DIFF_COMMANDS = REVIEW_DIFF_PATHS.map(
  (path) => `rtk git diff --no-ext-diff --unified=20 ${PR20_BASE_SHA} ${PR20_HEAD_SHA} -- ${path}`,
);
const REPOSITORY_FULL_NAME = "DXTimer/agent-canvas";
const REPOSITORY_ID = "1306760862";
const REPOSITORY_IDENTITY = "https://github.com/DXTimer/agent-canvas.git";
const INTEGRATION_ID = "github-pr20-production-read";
const PINNED_BUN = `${userHome()}/.codex/workflow-runtimes/bun/1.3.9/bun-darwin-aarch64/bun`;
const DOCKER = `${userHome()}/.local/bin/docker`;
const DOCKER_SOCKET = `${userHome()}/.orbstack/run/docker.sock`;
const temporaryDirectories: string[] = [];
const hardenedTargetModes: Array<{ path: string; mode: number }> = [];
let originalHuskyEnvironment: string | undefined;
let huskyEnvironmentOverridden = false;

afterEach(() => {
  for (const entry of hardenedTargetModes.splice(0).reverse()) {
    chmodSync(entry.path, entry.mode);
  }
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
  if (huskyEnvironmentOverridden) {
    if (originalHuskyEnvironment === undefined) delete process.env.HUSKY;
    else process.env.HUSKY = originalHuskyEnvironment;
    huskyEnvironmentOverridden = false;
  }
});

function hardenReadOnlyTree(path: string) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    for (const entry of readdirSync(path)) hardenReadOnlyTree(join(path, entry));
  }
  const mode = stat.mode & 0o777;
  if ((mode & 0o222) === 0) return;
  hardenedTargetModes.push({ path, mode });
  chmodSync(path, mode & ~0o222);
}

function sha256(value: unknown) {
  return createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex");
}

function sha256Text(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function git(root: string, ...args: string[]) {
  return execFileSync("/usr/bin/git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function databaseFile() {
  const directory = mkdtempSync(join(tmpdir(), "agent-canvas-pr20-package-"));
  temporaryDirectories.push(directory);
  return join(directory, "daemon.sqlite");
}

async function waitForTerminal(
  read: () => WorkflowExecutionRun | undefined,
  timeoutMs = 12 * 60_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = read();
    if (run && ["succeeded", "failed", "cancelled", "waiting_human"].includes(run.status)) {
      return run;
    }
    await Bun.sleep(100);
  }
  throw new Error(`PR #20 review package did not settle within ${timeoutMs}ms.`);
}

function ports(schema: Record<string, unknown>) {
  const properties = schema.properties as Record<string, Record<string, unknown>>;
  const required = new Set((schema.required as string[] | undefined) ?? []);
  return Object.entries(properties).map(([id, portSchema]) => ({
    id,
    schema: portSchema,
    required: required.has(id),
  }));
}

function capability(id: string) {
  const definition = WORKFLOW_ACTION_CAPABILITIES.find(
    (candidate) => candidate.capabilityId === id,
  );
  if (!definition) throw new Error(`Installed action ${id} is unavailable.`);
  return definition;
}

function actionStep(
  id: string,
  definition: WorkflowActionCapabilityDefinition,
  dependsOn: string[],
  profile?: { id: string; version: number },
) {
  return {
    id,
    title: definition.title,
    kind: "action" as const,
    capability: { capabilityId: definition.capabilityId, version: definition.version },
    ...(profile ? { profile } : {}),
    dependsOn,
    dependencyJoin: "all" as const,
    inputPorts: ports(definition.inputSchema),
    outputPorts: ports(definition.outputSchema),
  };
}

function reviewWorkflow(): WorkflowExecutableDocument {
  const snapshot = actionStep("snapshot", capability("pull_request.snapshot"), []);
  const verify = actionStep("verify", capability("repository.verification"), ["snapshot"], {
    id: "agent-canvas.verify-workflow",
    version: 3,
  });
  const analyze = {
    id: "analyze",
    title: "Review exact PR head",
    kind: "agent" as const,
    objective: [
      "Review the exact checked-out source for pull request #20 using only read-only repository inspection commands.",
      "Do not write files, use the network, or request user input.",
      `Run each of these repository inspection commands separately, exactly once, and run no other command:\n${REVIEW_DIFF_COMMANDS.map((command, index) => `${index + 1}. ${command}`).join("\n")}`,
      "Each command will require approval; wait for each approval response and use the per-file diff outputs together as the review evidence.",
      "Inspect multiple changed files named by the resolved snapshot and report concrete correctness, security, or maintainability findings only.",
      `Set outputs.analysis.repositoryIdentity exactly to ${REPOSITORY_IDENTITY}.`,
      `Set outputs.analysis.headSha exactly to ${PR20_HEAD_SHA}.`,
      "Set browserEvidenceRequired honestly based on the reviewed changes; no browser evidence is supplied in this non-browser acceptance.",
      "Finding ids must be stable short strings, and path/line must refer to the checked-out head when supplied.",
    ].join(" "),
    dependsOn: ["snapshot"],
    dependencyJoin: "all" as const,
    inputPorts: [{ id: "snapshot", schema: PULL_REQUEST_SNAPSHOT_V1_SCHEMA, required: true }],
    outputPorts: [{ id: "analysis", schema: REVIEW_ANALYSIS_V1_SCHEMA, required: true }],
    execution: {
      profileId: "default",
      context: { kind: "run_default" as const },
      capabilityReferences: [],
      skillReferences: [],
      mcpReferences: [],
      authority: { mode: "read_only" as const },
      limits: { timeoutMs: 5 * 60_000 },
      resultContract: {
        acceptance: "accept_valid_report" as const,
        outputSchema: {
          type: "object",
          properties: { analysis: REVIEW_ANALYSIS_V1_SCHEMA },
          required: ["analysis"],
          additionalProperties: false,
        },
      },
    },
  };
  const render = actionStep("render", capability("review_package.render"), [
    "snapshot",
    "verify",
    "analyze",
  ]);
  return {
    documentSchemaVersion: WORKFLOW_DOCUMENT_SCHEMA_VERSION,
    title: "PR #20 production review package acceptance",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [
      { id: "integrationId", schema: { type: "string" }, required: true },
      { id: "repositoryId", schema: { type: "string" }, required: true },
      { id: "pullRequestNumber", schema: { type: "integer" }, required: true },
      { id: "expectedHeadSha", schema: { type: "string" }, required: true },
    ],
    outputs: [
      { id: "reviewPackage", schema: REVIEW_PACKAGE_V1_SCHEMA, required: true },
      { id: "markdown", schema: { type: "string" }, required: true },
    ],
    steps: [snapshot, verify, analyze, render],
    dataBindings: [
      ...["integrationId", "repositoryId", "pullRequestNumber", "expectedHeadSha"].map(
        (inputId) => ({
          id: `workflow-${inputId}-to-snapshot`,
          source: { kind: "workflow_input" as const, inputId },
          target: { kind: "step_input" as const, stepId: "snapshot", inputId },
        }),
      ),
      {
        id: "snapshot-to-verify",
        source: { kind: "step_output", stepId: "snapshot", outputId: "snapshot" },
        target: { kind: "step_input", stepId: "verify", inputId: "snapshot" },
      },
      {
        id: "snapshot-to-analyze",
        source: { kind: "step_output", stepId: "snapshot", outputId: "snapshot" },
        target: { kind: "step_input", stepId: "analyze", inputId: "snapshot" },
      },
      {
        id: "snapshot-to-render",
        source: { kind: "step_output", stepId: "snapshot", outputId: "snapshot" },
        target: { kind: "step_input", stepId: "render", inputId: "snapshot" },
      },
      {
        id: "verification-to-render",
        source: { kind: "step_output", stepId: "verify", outputId: "verification" },
        target: { kind: "step_input", stepId: "render", inputId: "verification" },
      },
      {
        id: "analysis-to-render",
        source: { kind: "step_output", stepId: "analyze", outputId: "analysis" },
        target: { kind: "step_input", stepId: "render", inputId: "analysis" },
      },
      {
        id: "package-output",
        source: { kind: "step_output", stepId: "render", outputId: "reviewPackage" },
        target: { kind: "workflow_output", outputId: "reviewPackage" },
      },
      {
        id: "markdown-output",
        source: { kind: "step_output", stepId: "render", outputId: "markdown" },
        target: { kind: "workflow_output", outputId: "markdown" },
      },
    ],
    policies: { failureMode: "fail_fast" },
  };
}

test.skipIf(!enabled)(
  "composes a closed PR package through real GitHub, Codex app-server, and isolated verification",
  async () => {
    const startedAt = new Date().toISOString();
    originalHuskyEnvironment = process.env.HUSKY;
    huskyEnvironmentOverridden = true;
    process.env.HUSKY = "0";
    const targetRoot = process.env.AGENT_CANVAS_PR20_TARGET_ROOT;
    if (!targetRoot) throw new Error("AGENT_CANVAS_PR20_TARGET_ROOT is required.");
    expect(git(targetRoot, "rev-parse", "HEAD")).toBe(PR20_HEAD_SHA);
    expect(git(targetRoot, "status", "--porcelain", "--untracked-files=all")).toBe("");
    hardenReadOnlyTree(targetRoot);
    expect(statSync(targetRoot).mode & 0o222).toBe(0);
    const repositoryIdentity = canonicalRepositoryIdentity(
      git(targetRoot, "remote", "get-url", "origin"),
    );
    expect(repositoryIdentity).toBe(REPOSITORY_IDENTITY);

    const token = execFileSync(
      "/opt/homebrew/bin/gh",
      ["auth", "token", "--hostname", "github.com"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    ).trim();
    if (!token) throw new Error("The real GitHub read credential is unavailable.");
    const github = createGitHubReviewSnapshotPort({
      resolveBinding: (integrationId) => {
        if (integrationId !== INTEGRATION_ID) throw new Error("Unexpected integration binding.");
        return {
          integrationId,
          bindingId: "gh-keyring-active-account",
          githubHost: "github.com",
          repositoryId: REPOSITORY_ID,
          repositoryFullName: REPOSITORY_FULL_NAME,
          token,
          webhookSecret: "unused-read-only-acceptance",
        };
      },
    });

    const file = databaseFile();
    let db = new Database(file);
    initializeDaemonDatabase(db);
    const now = () => new Date().toISOString();
    const definitions = createWorkflowStore({ db, now });
    const legacyActions = createWorkflowActions({
      store: definitions,
      assertLocalWritable: () => undefined,
      now,
    });
    const actor = { kind: "system" as const, id: "pr20-review-package-live" };
    definitions.createWorkflowDraft(
      { workflowId: "pr20-review-package-live", executable: reviewWorkflow(), actor },
      now(),
    );
    definitions.activateWorkflowDraft(
      {
        workflowId: "pr20-review-package-live",
        expectedRevision: 0,
        expectedLayoutRevision: 0,
        actor,
        preflightIssues: [],
      },
      now(),
    );

    const runs = createWorkflowExecutionStore({ db, now, newId: randomUUID });
    const executions = createWorkflowAgentExecutionStore({ db });
    const context: FilesystemContextRecord = {
      id: "context-pr20-live",
      hostId: "host-pr20-live",
      path: targetRoot,
      type: "repo_worktree",
      label: "PR #20 exact review head",
      createdAt: now(),
      lastUsedAt: now(),
    };
    const instance: ProviderInstanceRecord = {
      id: "codex-app-server-pr20-live",
      hostId: context.hostId,
      kind: "codex-cli",
      transport: "codex-app-server",
      label: "Codex app-server PR #20 review acceptance",
      config: { approvalPolicy: "untrusted", sandbox: "read-only" },
      enabled: true,
      createdAt: now(),
      updatedAt: now(),
    };
    const sessions = new Map<string, SessionRecord>();
    const events = new Map<string, RuntimeEvent[]>();
    const bindings = new Map<string, ProviderSessionBinding>();
    const asynchronousErrors: unknown[] = [];
    const approvalRequests: Array<{ tool: string; detail: unknown }> = [];
    const approvedInspectionCommands: string[] = [];
    const runtimeRef: { current?: WorkflowAgentRuntime } = {};
    const provider = createCodexAppServerProvider({
      instance,
      lookupSession: (sessionId) => sessions.get(sessionId),
      codexBinaryPath: `${userHome()}/.local/share/mise/shims/codex`,

      updateAdapterSessionId: (sessionId, adapterSessionId) => {
        const current = sessions.get(sessionId);
        if (current) sessions.set(sessionId, { ...current, adapterSessionId, updatedAt: now() });
      },
      now,
    });
    const observeApprovalResponse = (response: ReturnType<typeof provider.respondToApproval>) => {
      void response
        .then((result) => {
          if (result.status !== "accepted")
            asynchronousErrors.push(new Error(`Approval response was ${result.status}.`));
        })
        .catch((error) => {
          asynchronousErrors.push(error);
        });
    };
    provider.onEvent((event) => {
      events.set(event.sessionId, [...(events.get(event.sessionId) ?? []), event]);
      const binding = bindings.get(event.sessionId);
      if (event.type === "approval_request" && binding) {
        approvalRequests.push({ tool: event.tool, detail: event.detail });
        const detail =
          event.detail && typeof event.detail === "object" && !Array.isArray(event.detail)
            ? (event.detail as Record<string, unknown>)
            : undefined;
        const command = typeof detail?.command === "string" ? detail.command : "";
        const matchedInspectionCommand = REVIEW_DIFF_COMMANDS.find((candidate) =>
          new Set([candidate, `/bin/zsh -c '${candidate}'`, `/bin/zsh -lc '${candidate}'`]).has(
            command,
          ),
        );
        const exactReadOnlyInspection =
          matchedInspectionCommand !== undefined &&
          !approvedInspectionCommands.includes(matchedInspectionCommand) &&
          detail?.cwd === targetRoot &&
          (detail.reason === undefined || detail.reason === null) &&
          (detail.networkApprovalContext === undefined || detail.networkApprovalContext === null) &&
          event.tool !== "apply_patch";
        if (exactReadOnlyInspection) {
          approvedInspectionCommands.push(matchedInspectionCommand);
          observeApprovalResponse(
            provider.respondToApproval(
              binding,
              event.requestId,
              "allow",
              "Approved only for the pinned Git diff in the provider's read-only, network-disabled sandbox.",
            ),
          );
        } else {
          observeApprovalResponse(
            provider.respondToApproval(
              binding,
              event.requestId,
              "deny",
              "Only the exact pinned Git diff command is authorized for this read-only acceptance.",
            ),
          );
        }
      } else if (event.type === "user_input_request" && binding) {
        void provider
          .respondToUserInput(
            binding,
            event.requestId,
            "Do not ask questions; finish with the available read-only evidence.",
          )
          .catch((error) => asynchronousErrors.push(error));
      }
      void runtimeRef.current?.observeRuntimeEvent(event).catch((error) => {
        asynchronousErrors.push(error);
      });
    });
    const launches = createSessionLaunchManager({
      db,
      localHostId: context.hostId,
      now,
      resolveAllocation: async ({ reservedSessionId }) => {
        const session = sessions.get(reservedSessionId);
        return session ? { verdict: "occupied", session } : { verdict: "available" };
      },
      createSession: async (request, options): Promise<StartSessionResponse> => {
        const session: SessionRecord = {
          id: options.reservedSessionId,
          hostId: context.hostId,
          contextId: context.id,
          runtimeAdapter: "codex-cli",
          status: "starting",
          title: request.title ?? "PR #20 review analysis",
          prompt: request.prompt,
          launchOptions: request.launchOptions,
          createdAt: now(),
          updatedAt: now(),
        };
        sessions.set(session.id, session);
        bindings.set(session.id, provider.startSession({ session, context, request }));
        return { session, node: { id: `node-${session.id}` } as CanvasNodeRecord };
      },
      emitDelta: (delta) => {
        if (delta.kind === "session_launch") {
          void runtimeRef.current?.handleSessionLaunch(delta.operation).catch((error) => {
            asynchronousErrors.push(error);
          });
        }
      },
    });

    const reviewActions = createReviewActionRegistrations({
      repositories: {
        resolve: async ({ contextId, contextRevisionId }) => {
          if (contextId !== context.id || contextRevisionId !== PR20_HEAD_SHA) {
            throw new Error("Review action requested a different repository context.");
          }
          return {
            hostId: context.hostId,
            contextId,
            contextRevisionId,
            rootPath: targetRoot,
            repositoryIdentity,
            headSha: git(targetRoot, "rev-parse", "HEAD"),
            clean: git(targetRoot, "status", "--porcelain", "--untracked-files=all") === "",
          };
        },
        hasCommit: async (_context, sha) => {
          try {
            git(targetRoot, "cat-file", "-e", `${sha}^{commit}`);
            return true;
          } catch {
            return false;
          }
        },
      },
      pullRequests: github,
      verificationExecutablePath: PINNED_BUN,
      verificationContainerHost: {
        engineExecutablePath: DOCKER,
        engineSocketPath: DOCKER_SOCKET,
      },
      now,
    });
    const schedulerRef: { current?: WorkflowScheduler } = {};
    runtimeRef.current = createWorkflowAgentRuntime({
      store: definitions,
      executions,
      actions: legacyActions,
      assertLocalWritable: () => undefined,
      assertLocalPathApproved: () => undefined,
      localHostId: context.hostId,
      getContext: () => context,
      getProviderInstance: () => instance,
      enqueueSessionLaunch: (key, request, expectation) =>
        launches.enqueuePinned(key, request, expectation),
      findSessionLaunch: (key) =>
        launches.list().find((operation) => operation.idempotencyKey === key),
      retrySessionLaunch: (launchId) => launches.retry(launchId),
      getSession: (sessionId) => sessions.get(sessionId),
      listRuntimeEvents: (sessionId) => events.get(sessionId) ?? [],
      reportOutcome: async (outcome) => {
        await schedulerRef.current!.reportAgentOutcome(outcome);
      },
      validateResult: (result, contract) => {
        const errors = contract.outputSchema
          ? validateWorkflowJsonValue(contract.outputSchema, result.outputs, "outputs").map(
              (issue) => issue.message,
            )
          : [];
        return errors.length ? { valid: false, errors } : { valid: true };
      },
      now,
    });
    const scheduler = createWorkflowScheduler({
      definitions,
      runs,
      outbox: definitions,
      actions: reviewActions,
      resolveAgentExecution: async ({ request, step }) => ({
        hostId: context.hostId,
        contextId: context.id,
        contextRevisionId: PR20_HEAD_SHA,
        runtimeAdapter: "codex-cli",
        providerInstanceId: instance.id,
        providerTransport: instance.transport,
        providerConfigDigest: providerInstanceConfigDigest(instance),
        runtimeMode: request.execution.runtimeMode,
        profileId: step.execution.profileId,
        capabilityReferences: step.execution.capabilityReferences,
        skillReferences: step.execution.skillReferences,
        mcpReferences: step.execution.mcpReferences,
        authority: step.execution.authority,
        limits: step.execution.limits,
      }),
      dispatchAgent: (request) => runtimeRef.current!.dispatchResolvedAgentEffect(request),
      findAgentExecution: (effectId) =>
        runtimeRef.current!.listExecutions().find((execution) => execution.effectId === effectId),
      cancelAgentExecution: (executionId, attemptFence) =>
        runtimeRef.current!.cancelExecution(executionId, attemptFence),
      now,
      newId: randomUUID,
      ownerId: "pr20-review-package-live",
    });
    schedulerRef.current = scheduler;

    try {
      const started = await scheduler.start(
        {
          workflowId: "pr20-review-package-live",
          inputs: {
            integrationId: INTEGRATION_ID,
            repositoryId: REPOSITORY_ID,
            pullRequestNumber: 20,
            expectedHeadSha: PR20_HEAD_SHA,
          },
          execution: {
            contextId: context.id,
            contextRevisionId: PR20_HEAD_SHA,
            providerInstanceId: instance.id,
            runtimeMode: "approval-required",
          },
        },
        actor,
      );
      const completed = await waitForTerminal(() => runs.getRun(started.id));
      if (completed.status !== "succeeded") {
        throw new Error(
          `PR #20 review package failed: ${canonicalWorkflowJson({
            status: completed.status,
            steps: completed.steps.map((step) => ({
              id: step.stepId,
              status: step.status,
              error: step.error,
            })),
            approvalRequests,
          })}`,
        );
      }
      const snapshot = completed.steps.find((step) => step.stepId === "snapshot")?.outputs
        .snapshot as PullRequestSnapshotV1;
      const verification = completed.steps.find((step) => step.stepId === "verify")?.outputs
        .verification as RepositoryVerificationV1;
      const analysis = completed.steps.find((step) => step.stepId === "analyze")?.outputs
        .analysis as ReviewAnalysisV1;
      const reviewPackage = completed.outputs.reviewPackage as ReviewPackageV1;
      const markdown = completed.outputs.markdown as string;
      expect(snapshot).toMatchObject({
        pullRequestNumber: 20,
        state: "closed",
        headSha: PR20_HEAD_SHA,
        repositoryIdentity: REPOSITORY_IDENTITY,
        filesComplete: true,
      });
      expect(verification).toMatchObject({
        passed: true,
        complete: true,
        headSha: PR20_HEAD_SHA,
        profile: { id: "agent-canvas.verify-workflow", version: 3 },
        sandbox: { testSummary: { passed: 82, failed: 0, skipped: 0 } },
      });
      expect(analysis).toMatchObject({
        version: 1,
        repositoryIdentity: REPOSITORY_IDENTITY,
        headSha: PR20_HEAD_SHA,
      });
      expect(reviewPackage.readyForHumanDecision).toBe(false);
      expect(reviewPackage.blockers).toContain("Pull request is not open.");
      expect(markdown).toContain("Ready for human decision: no");
      const analysisAttempt = completed.attempts.find((attempt) => attempt.stepId === "analyze")!;
      const analysisExecution = executions.get(analysisAttempt.executorId!);
      const analysisEvents = analysisExecution?.sessionId
        ? (events.get(analysisExecution.sessionId) ?? [])
        : [];
      const completedReadTools = analysisEvents.filter(
        (event) =>
          event.type === "tool_call" &&
          event.status === "completed" &&
          REVIEW_DIFF_COMMANDS.some((command) => event.name.includes(command)),
      );
      expect(analysisExecution?.sessionId).toBeTruthy();
      expect(completedReadTools).toHaveLength(REVIEW_DIFF_COMMANDS.length);
      expect(approvedInspectionCommands).toEqual(REVIEW_DIFF_COMMANDS);
      expect(approvalRequests).toHaveLength(REVIEW_DIFF_COMMANDS.length);
      expect(analysisEvents.some((event) => event.type === "file_changed")).toBe(false);
      expect(asynchronousErrors).toEqual([]);
      expect(git(targetRoot, "rev-parse", "HEAD")).toBe(PR20_HEAD_SHA);
      expect(git(targetRoot, "status", "--porcelain", "--untracked-files=all")).toBe("");

      const receiptPath = process.env.AGENT_CANVAS_PR20_PACKAGE_RECEIPT;
      if (receiptPath) {
        writeFileSync(
          receiptPath,
          `${canonicalWorkflowJson({
            schemaVersion: 1,
            acceptance: "pr20-production-review-package",
            harnesses: {
              pullRequest: "github.workflow-review.read-only@1",
              analysis: "codex-app-server",
              verification: "agent-canvas.verify-workflow@3",
              renderer: "review_package.render@1",
            },
            gitCommit: execFileSync("/usr/bin/git", ["rev-parse", "HEAD"], {
              cwd: process.cwd(),
              encoding: "utf8",
            }).trim(),
            startedAt,
            completedAt: now(),
            run: {
              id: completed.id,
              workflowId: completed.workflowId,
              version: completed.workflowVersion,
              digest: completed.workflowDigest,
              status: completed.status,
            },
            snapshot,
            snapshotDigest: sha256(snapshot),
            verification,
            verificationDigest: sha256(verification),
            analysis,
            analysisDigest: sha256(analysis),
            analysisProvider: {
              id: instance.id,
              kind: instance.kind,
              transport: instance.transport,
              executionId: analysisExecution?.id,
              sessionId: analysisExecution?.sessionId,
              completedReadTools: completedReadTools.map((event) =>
                event.type === "tool_call" ? event.name : "",
              ),
              approvedInspectionCommandDigests: approvedInspectionCommands.map(sha256Text),
              approvalRequests: approvalRequests.length,
            },
            reviewPackage,
            reviewPackageDigest: sha256(reviewPackage),
            markdownDigest: sha256Text(markdown),
            attempts: completed.attempts.map((attempt) => ({
              stepId: attempt.stepId,
              attempt: attempt.attempt,
              attemptId: attempt.id,
              attemptFenceDigest: attempt.attemptFence
                ? sha256Text(attempt.attemptFence)
                : undefined,
              resultDigest: attempt.resultDigest,
              status: attempt.status,
              completedAt: attempt.completedAt,
            })),
            artifacts: completed.artifacts.map((artifact) => ({
              id: artifact.id,
              stepId: artifact.stepId,
              attempt: artifact.attempt,
              kind: artifact.kind,
              mediaType: artifact.mediaType,
              digest: artifact.digest,
              applicability: artifact.applicability,
              createdAt: artifact.createdAt,
            })),
            assertions: {
              realGitHubRead: true,
              realAgentSession: true,
              readToolsObserved: true,
              isolatedVerificationPassed: true,
              exactRepositoryAndHead: true,
              hostReadOnlyFence: true,
              closedPullRequestNotReady: true,
              remoteWrites: false,
              workspaceWrites: false,
            },
          })}\n`,
          { flag: "wx", mode: 0o600 },
        );
      }

      for (const binding of bindings.values()) await provider.stopSession(binding);
      bindings.clear();
      db.close();
      db = new Database(file);
      initializeDaemonDatabase(db);
      const reopened = createWorkflowExecutionStore({ db, now, newId: randomUUID }).getRun(
        completed.id,
      );
      expect(reopened?.status).toBe("succeeded");
      expect(reopened?.outputs.reviewPackage).toEqual(reviewPackage);
      expect(reopened?.artifacts.some((artifact) => artifact.kind === "markdown")).toBe(true);
    } finally {
      for (const binding of bindings.values()) await provider.stopSession(binding);
      db.close();
    }
  },
  15 * 60_000,
);
