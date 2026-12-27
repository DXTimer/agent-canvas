import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
  constants as fsConstants,
  accessSync,
  chmodSync,
  copyFileSync,
  createReadStream,
  mkdtempSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, dirname, join } from "node:path";
import {
  canonicalWorkflowJson,
  validateWorkflowJsonValue,
  type StartWorkflowExecutionRequest,
  type WorkflowActionCapabilityDefinition,
  type WorkflowActionProfileReference,
  type WorkflowContainerRepositoryVerificationProfile,
  type WorkflowRepositoryVerificationProfile,
  type WorkflowResolvedActionSnapshot,
} from "@agent-canvas/shared";
import { canonicalRepositoryIdentity } from "../projects/repository-identity";
import {
  WORKFLOW_ACTION_CAPABILITIES,
  WORKFLOW_ACTION_PROFILES,
  workflowActionProfileDigest,
  workflowCapabilityDigest,
} from "./execution-dependencies";
import type { WorkflowActionRegistration } from "./scheduler";
import {
  PULL_REQUEST_SNAPSHOT_V1_SCHEMA,
  REPOSITORY_VERIFICATION_V1_SCHEMA,
  REVIEW_ANALYSIS_V1_SCHEMA,
  type PullRequestSnapshotV1,
  type RepositoryVerificationV1,
  type ReviewAnalysisV1,
  type ReviewFindingV1,
  type ReviewPackageV1,
} from "./review-action-contracts";
import {
  createDockerVerificationAdapter,
  type DockerVerificationHost,
} from "./docker-verification";

const DIAGNOSTIC_TAIL_BYTES = 16 * 1_024;
const SHA_PATTERN = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u;

export type TrustedRepositoryActionContext = {
  hostId: string;
  contextId: string;
  contextRevisionId?: string;
  rootPath: string;
  repositoryIdentity: string;
  headSha: string;
  clean: boolean;
};

export type RepositoryActionContextPort = {
  resolve(input: {
    contextId: string;
    contextRevisionId?: string;
  }): Promise<TrustedRepositoryActionContext>;
  hasCommit(context: TrustedRepositoryActionContext, sha: string): Promise<boolean>;
};

/** Implemented by an authenticated, scoped provider adapter; never receives tokens from a workflow. */
export type PullRequestSnapshotPort = {
  snapshot(input: {
    integrationId: string;
    repositoryId: string;
    pullRequestNumber: number;
  }): Promise<PullRequestSnapshotV1>;
};

export type ReviewActionDependencies = {
  repositories: RepositoryActionContextPort;
  pullRequests: PullRequestSnapshotPort;
  verificationExecutablePath: string;
  verificationContainerHost?: DockerVerificationHost;
  now?: () => string;
};

function digest(value: unknown) {
  return createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex");
}

function assertSchema(schema: Record<string, unknown>, value: unknown, label: string) {
  const issues = validateWorkflowJsonValue(schema, value, label);
  if (issues.length) throw new Error(issues.map((issue) => issue.message).join(" "));
}

function assertBoundedText(value: string, label: string, maxLength: number) {
  if (!value.trim() || value.length > maxLength) {
    throw new Error(`${label} must contain between 1 and ${maxLength} characters.`);
  }
}

function assertSnapshot(snapshot: PullRequestSnapshotV1) {
  assertSchema(PULL_REQUEST_SNAPSHOT_V1_SCHEMA, snapshot, "snapshot");
  if (!SHA_PATTERN.test(snapshot.baseSha) || !SHA_PATTERN.test(snapshot.headSha)) {
    throw new Error("Pull request base and head must be full hexadecimal commit ids.");
  }
  if (!Number.isInteger(snapshot.pullRequestNumber) || snapshot.pullRequestNumber < 1) {
    throw new Error("Pull request number must be a positive integer.");
  }
  if (snapshot.files.length > 1_000 || snapshot.checks.length > 500) {
    throw new Error("Pull request snapshot exceeds installed file or check count limits.");
  }
  assertBoundedText(snapshot.title, "Pull request title", 1_000);
  const url = new URL(snapshot.url);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("Pull request URL must be a credential-free canonical HTTPS URL.");
  }
  if (!Number.isFinite(Date.parse(snapshot.observedAt))) {
    throw new Error("Pull request snapshot observedAt is invalid.");
  }
  for (const file of snapshot.files) {
    assertBoundedText(file.path, "Pull request file path", 4_096);
    if (file.previousPath) assertBoundedText(file.previousPath, "Previous file path", 4_096);
    if (file.additions < 0 || file.deletions < 0) {
      throw new Error("Pull request file counts cannot be negative.");
    }
  }
  const snapshotTextBytes = snapshot.files.reduce(
    (total, file) =>
      total + Buffer.byteLength(file.path) + Buffer.byteLength(file.previousPath ?? ""),
    0,
  );
  if (snapshotTextBytes > 2 * 1_024 * 1_024) {
    throw new Error("Pull request snapshot path evidence exceeds the installed byte limit.");
  }
  for (const check of snapshot.checks) assertBoundedText(check.name, "Check name", 500);
}

async function fileDigest(path: string) {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return hash.digest("hex");
}

async function commandVersion(executablePath: string) {
  return await new Promise<string>((resolve, reject) => {
    const child = spawn(executablePath, ["--version"], {
      env: { PATH: `${dirname(executablePath)}:/usr/bin:/bin`, CI: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= 4_096) stdout.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= 4_096) stderr.push(chunk);
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) {
        reject(
          new Error(
            `Installed executable version probe failed: ${Buffer.concat(stderr).toString("utf8").trim()}`,
          ),
        );
        return;
      }
      resolve(Buffer.concat(stdout).toString("utf8").trim().split("\n")[0] ?? "");
    });
  });
}

async function stageVerifiedExecutable(input: { sourcePath: string; expectedDigest: string }) {
  const sourcePath = realpathSync(input.sourcePath);
  const stagingDirectory = mkdtempSync(join(tmpdir(), "agent-canvas-verified-runtime-"));
  const executablePath = join(stagingDirectory, "bun");
  try {
    copyFileSync(sourcePath, executablePath, fsConstants.COPYFILE_EXCL);
    chmodSync(executablePath, 0o555);
    const executableDigest = await fileDigest(executablePath);
    if (executableDigest !== input.expectedDigest) {
      throw new Error("Verification executable does not match the installed profile digest.");
    }
    return { sourcePath, stagingDirectory, executablePath, executableDigest };
  } catch (error) {
    rmSync(stagingDirectory, { recursive: true, force: true });
    throw error;
  }
}

function capability(id: string) {
  const definition = WORKFLOW_ACTION_CAPABILITIES.find((item) => item.capabilityId === id);
  if (!definition) throw new Error(`Installed action capability is missing: ${id}@1`);
  return definition;
}

function profile(reference: WorkflowActionProfileReference) {
  const installed = WORKFLOW_ACTION_PROFILES.find(
    (item) => item.id === reference.id && item.version === reference.version,
  );
  if (!installed)
    throw new Error(`Action profile ${reference.id}@${reference.version} is not installed.`);
  return installed;
}

function isContainerProfile(
  installed: WorkflowRepositoryVerificationProfile,
): installed is WorkflowContainerRepositoryVerificationProfile {
  return installed.sandbox.kind === "docker_container" && installed.toolchain.kind === "oci_image";
}

function sameContext(
  request: StartWorkflowExecutionRequest,
  context: TrustedRepositoryActionContext,
) {
  return (
    context.contextId === request.execution.contextId &&
    (request.execution.contextRevisionId === undefined ||
      context.contextRevisionId === request.execution.contextRevisionId)
  );
}

async function resolveAction(
  definition: WorkflowActionCapabilityDefinition,
  dependencies: ReviewActionDependencies,
  dockerAdapter: ReturnType<typeof createDockerVerificationAdapter>,
  input: Parameters<WorkflowActionRegistration["resolve"]>[0],
): Promise<WorkflowResolvedActionSnapshot> {
  const context = await dependencies.repositories.resolve({
    contextId: input.request.execution.contextId,
    contextRevisionId: input.request.execution.contextRevisionId,
  });
  if (!sameContext(input.request, context))
    throw new Error("Repository context identity changed during resolution.");
  const resolved: WorkflowResolvedActionSnapshot = {
    capability: { ...definition, digest: workflowCapabilityDigest(definition) },
    context: {
      hostId: context.hostId,
      contextId: context.contextId,
      contextRevisionId: context.contextRevisionId,
    },
    runPurpose: input.runPurpose,
    evaluationMode: input.evaluationMode,
  };
  if (definition.profile.requirement === "forbidden") return resolved;
  if (!input.step.profile)
    throw new Error("The action requires an exact installed profile reference.");
  const installed = profile(input.step.profile);
  if (
    installed.kind !== definition.profile.kind ||
    canonicalRepositoryIdentity(context.repositoryIdentity) !== installed.repositoryIdentity
  ) {
    throw new Error("The installed action profile does not permit this repository context.");
  }
  if (isContainerProfile(installed)) {
    const containerResolved = await dockerAdapter.resolve({
      profile: installed,
      rootPath: context.rootPath,
      headSha: context.headSha,
    });
    resolved.profile = {
      reference: input.step.profile,
      digest: workflowActionProfileDigest(installed),
      profile: installed,
      ...containerResolved,
      argvDigest: digest(installed.argv),
      sandboxDigest: digest(installed.sandbox),
    };
    return resolved;
  }
  if (!isAbsolute(dependencies.verificationExecutablePath)) {
    throw new Error("Verification executable must be configured with a trusted absolute path.");
  }
  if (
    installed.sandbox.kind !== "macos_sandbox_exec" ||
    installed.toolchain.kind !== "native_archive" ||
    process.platform !== "darwin"
  ) {
    throw new Error("Verification requires the installed macOS sandbox-exec host adapter.");
  }
  try {
    accessSync("/usr/bin/sandbox-exec", fsConstants.X_OK);
  } catch {
    throw new Error("Verification requires executable /usr/bin/sandbox-exec on this host.");
  }
  const platform = `${process.platform}-${process.arch}`;
  if (platform !== installed.toolchain.platform) {
    throw new Error(
      `Verification profile requires ${installed.toolchain.platform}, observed ${platform}.`,
    );
  }
  const staged = await stageVerifiedExecutable({
    sourcePath: dependencies.verificationExecutablePath,
    expectedDigest: installed.toolchain.executableSha256,
  });
  let observedCommandVersion: string;
  try {
    observedCommandVersion = await commandVersion(staged.executablePath);
  } finally {
    rmSync(staged.stagingDirectory, { recursive: true, force: true });
  }
  if (observedCommandVersion !== installed.commandVersion) {
    throw new Error(
      `Verification profile requires ${installed.commandName} ${installed.commandVersion}, observed ${observedCommandVersion || "unknown"}.`,
    );
  }
  resolved.profile = {
    reference: input.step.profile,
    digest: workflowActionProfileDigest(installed),
    profile: installed,
    executablePath: staged.sourcePath,
    executableDigest: staged.executableDigest,
    observedCommandVersion,
    argvDigest: digest(installed.argv),
    sandboxDigest: digest(installed.sandbox),
  };
  return resolved;
}

function sandboxPath(path: string) {
  return JSON.stringify(path);
}

function directoryAncestors(path: string) {
  const ancestors: string[] = [];
  for (let current = dirname(path); current !== dirname(current); current = dirname(current)) {
    ancestors.push(current);
  }
  return ancestors.reverse();
}

/** Code-owned macOS policy used for every repository verification process. */
export function buildVerificationSandboxProfile(input: {
  rootPath: string;
  executablePath: string;
  ephemeralHome: string;
}) {
  const rootPath = realpathSync(input.rootPath);
  const executablePath = realpathSync(input.executablePath);
  const ephemeralHome = realpathSync(input.ephemeralHome);
  // Bun's `run` command resolves cwd by opening each ancestor directory. Grant
  // the directory objects themselves, never their sibling subtrees.
  const worktreeAncestorReads = directoryAncestors(rootPath).map(
    (path) => `  (literal ${sandboxPath(path)})`,
  );
  return [
    "(version 1)",
    "(deny default)",
    "(allow process*)",
    "(allow signal (target self))",
    "(allow sysctl-read)",
    "(allow file-read-metadata)",
    "(allow mach-lookup",
    '  (global-name "com.apple.system.logger")',
    '  (global-name "com.apple.cfprefsd.daemon")',
    '  (global-name "com.apple.cfprefsd.agent"))',
    "(allow file-read*",
    '  (literal "/")',
    '  (subpath "/System")',
    '  (subpath "/usr")',
    '  (subpath "/bin")',
    '  (subpath "/sbin")',
    '  (subpath "/Library")',
    '  (subpath "/private/etc")',
    '  (subpath "/private/var/db")',
    '  (subpath "/dev")',
    ...worktreeAncestorReads,
    `  (subpath ${sandboxPath(rootPath)})`,
    `  (literal ${sandboxPath(executablePath)})`,
    `  (subpath ${sandboxPath(ephemeralHome)}))`,
    "(allow file-write*",
    '  (literal "/dev/null")',
    '  (literal "/dev/dtracehelper")',
    `  (subpath ${sandboxPath(ephemeralHome)}))`,
    '(allow file-ioctl (literal "/dev/dtracehelper"))',
    "(deny network*)",
  ].join("\n");
}

class BoundedStreamCapture {
  readonly hash = createHash("sha256");
  readonly chunks: Buffer[] = [];
  bytes = 0;
  retainedBytes = 0;
  exceeded = false;

  constructor(
    readonly maxBytes: number,
    readonly onExceeded: () => void,
  ) {}

  push(chunk: Buffer) {
    this.hash.update(chunk);
    this.bytes += chunk.length;
    if (this.bytes > this.maxBytes && !this.exceeded) {
      this.exceeded = true;
      this.onExceeded();
    }
    this.chunks.push(chunk);
    this.retainedBytes += chunk.length;
    while (this.retainedBytes > DIAGNOSTIC_TAIL_BYTES && this.chunks.length) {
      const first = this.chunks[0]!;
      const overflow = this.retainedBytes - DIAGNOSTIC_TAIL_BYTES;
      if (first.length <= overflow) {
        this.chunks.shift();
        this.retainedBytes -= first.length;
      } else {
        this.chunks[0] = first.subarray(overflow);
        this.retainedBytes -= overflow;
      }
    }
  }

  result() {
    return {
      bytes: this.bytes,
      digest: this.hash.digest("hex"),
      truncated: this.bytes > this.retainedBytes,
      tail: sanitizeDiagnosticTail(Buffer.concat(this.chunks).toString("utf8")),
    };
  }
}

function sanitizeDiagnosticTail(value: string) {
  return value
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/gu, "")
    .replace(
      /\b(authorization|password|passwd|secret|token|api[_-]?key)\b\s*[:=]\s*([^\s,;]+)/giu,
      "$1=[REDACTED]",
    )
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/giu, "$1[REDACTED]")
    .replace(
      /\b(gh[opsu]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]+)\b/gu,
      "[REDACTED]",
    )
    .slice(-DIAGNOSTIC_TAIL_BYTES);
}

/** Internal host primitive; callers supply only installed-code command data. */
export async function executeVerificationSandboxProcess(input: {
  executablePath: string;
  argv: readonly string[];
  cwd: string;
  ephemeralHome: string;
  sandboxProfile: string;
  timeoutMs: number;
  maxStdoutBytes: number;
  maxStderrBytes: number;
}) {
  // A detached group lets the daemon reap ordinary descendants after success,
  // timeout, or output overflow. A hostile descendant can create a new session
  // before the group kill; Seatbelt policy inheritance still leaves it without
  // network, user-file reads, or durable writes, but this is not a macOS cgroup.
  let timedOut = false;
  let killedForOutput = false;
  let child: ReturnType<typeof spawn>;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
  const signalGroup = (signal: NodeJS.Signals) => {
    if (!child?.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Once the group leader has exited, ESRCH is expected and EPERM can
      // indicate a stale/reused process-group identity. Do not signal a group
      // that is no longer demonstrably owned by this action.
      if (code !== "ESRCH" && code !== "EPERM") throw error;
    }
  };
  const terminate = () => {
    signalGroup("SIGTERM");
    if (!forceKillTimer) {
      forceKillTimer = setTimeout(() => signalGroup("SIGKILL"), 2_000);
      forceKillTimer.unref?.();
    }
  };
  const killForOutput = () => {
    killedForOutput = true;
    terminate();
  };
  const stdout = new BoundedStreamCapture(input.maxStdoutBytes, killForOutput);
  const stderr = new BoundedStreamCapture(input.maxStderrBytes, killForOutput);
  try {
    const completed = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve, reject) => {
      child = spawn(
        "/usr/bin/sandbox-exec",
        ["-p", input.sandboxProfile, input.executablePath, ...input.argv],
        {
          cwd: input.cwd,
          env: {
            PATH: `${dirname(input.executablePath)}:/usr/bin:/bin`,
            HOME: input.ephemeralHome,
            TMPDIR: input.ephemeralHome,
            CI: "1",
          },
          detached: true,
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
      const timer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, input.timeoutMs);
      timer.unref?.();
      child.once("close", () => {
        clearTimeout(timer);
        signalGroup("SIGKILL");
        if (forceKillTimer) clearTimeout(forceKillTimer);
      });
    });
    return {
      completed,
      timedOut,
      outputLimitExceeded: killedForOutput,
      stdout: stdout.result(),
      stderr: stderr.result(),
    };
  } finally {
    signalGroup("SIGKILL");
  }
}

async function runNativeVerification(input: {
  snapshot: PullRequestSnapshotV1;
  resolvedAction: WorkflowResolvedActionSnapshot;
  context: TrustedRepositoryActionContext;
  now: () => string;
}): Promise<RepositoryVerificationV1> {
  const resolvedProfile = input.resolvedAction.profile;
  if (!resolvedProfile) throw new Error("Pinned verification profile is missing.");
  const installed = resolvedProfile.profile;
  if (
    canonicalRepositoryIdentity(input.context.repositoryIdentity) !==
      installed.repositoryIdentity ||
    input.context.headSha !== input.snapshot.headSha ||
    !input.context.clean
  ) {
    throw new Error(
      "Verification requires a clean managed worktree at the exact pull request head.",
    );
  }
  if (installed.sandbox.kind !== "macos_sandbox_exec" || process.platform !== "darwin") {
    throw new Error("The installed verification sandbox is unavailable on this host.");
  }
  const staged = await stageVerifiedExecutable({
    sourcePath: resolvedProfile.executablePath,
    expectedDigest: resolvedProfile.executableDigest,
  });
  const ephemeralHome = realpathSync(
    mkdtempSync(join(tmpdir(), "agent-canvas-verification-home-")),
  );
  const rootPath = realpathSync(input.context.rootPath);
  const sandboxProfile = buildVerificationSandboxProfile({
    rootPath,
    executablePath: staged.executablePath,
    ephemeralHome,
  });
  const startedAt = input.now();
  let sandboxed: Awaited<ReturnType<typeof executeVerificationSandboxProcess>>;
  try {
    const observedCommandVersion = await commandVersion(staged.executablePath);
    if (observedCommandVersion !== resolvedProfile.observedCommandVersion) {
      throw new Error("Pinned verification executable changed after run creation.");
    }
    sandboxed = await executeVerificationSandboxProcess({
      executablePath: staged.executablePath,
      argv: installed.argv,
      cwd: rootPath,
      ephemeralHome,
      sandboxProfile,
      timeoutMs: installed.timeoutMs,
      maxStdoutBytes: installed.maxStdoutBytes,
      maxStderrBytes: installed.maxStderrBytes,
    });
  } finally {
    rmSync(ephemeralHome, { recursive: true, force: true });
    rmSync(staged.stagingDirectory, { recursive: true, force: true });
  }
  const complete =
    !sandboxed.timedOut && !sandboxed.outputLimitExceeded && sandboxed.completed.signal === null;
  return {
    version: 1,
    profile: {
      id: installed.id,
      version: installed.version,
      digest: resolvedProfile.digest,
    },
    repositoryIdentity: installed.repositoryIdentity,
    headSha: input.snapshot.headSha,
    observedCommandVersion: resolvedProfile.observedCommandVersion,
    argvDigest: resolvedProfile.argvDigest,
    sandbox: {
      kind: "macos_sandbox_exec",
      digest: resolvedProfile.sandboxDigest,
      networkDenied: true,
      userFilesIsolated: true,
    },
    startedAt,
    completedAt: input.now(),
    ...(sandboxed.completed.code === null ? {} : { exitCode: sandboxed.completed.code }),
    ...(sandboxed.completed.signal ? { signal: sandboxed.completed.signal } : {}),
    timedOut: sandboxed.timedOut,
    outputLimitExceeded: sandboxed.outputLimitExceeded,
    passed: complete && sandboxed.completed.code === 0,
    complete,
    stdout: sandboxed.stdout,
    stderr: sandboxed.stderr,
  };
}

async function runContainerVerification(input: {
  snapshot: PullRequestSnapshotV1;
  resolvedAction: WorkflowResolvedActionSnapshot;
  context: TrustedRepositoryActionContext;
  dockerAdapter: ReturnType<typeof createDockerVerificationAdapter>;
  runId: string;
  attemptFence: string;
  now: () => string;
}): Promise<RepositoryVerificationV1> {
  const resolvedProfile = input.resolvedAction.profile;
  if (
    !resolvedProfile ||
    !isContainerProfile(resolvedProfile.profile) ||
    !resolvedProfile.container
  ) {
    throw new Error("Pinned container verification profile is missing.");
  }
  const installed = resolvedProfile.profile;
  if (
    canonicalRepositoryIdentity(input.context.repositoryIdentity) !==
      installed.repositoryIdentity ||
    input.context.headSha !== input.snapshot.headSha ||
    !input.context.clean
  ) {
    throw new Error(
      "Container verification requires a clean managed worktree at the exact pull request head.",
    );
  }
  const startedAt = input.now();
  const executed = await input.dockerAdapter.execute({
    profile: installed,
    resolved: resolvedProfile.container,
    rootPath: input.context.rootPath,
    headSha: input.snapshot.headSha,
    runId: input.runId,
    attemptFence: input.attemptFence,
  });
  const complete =
    !executed.process.timedOut &&
    !executed.process.outputLimitExceeded &&
    executed.process.signal === null;
  return {
    version: 1,
    profile: { id: installed.id, version: installed.version, digest: resolvedProfile.digest },
    repositoryIdentity: installed.repositoryIdentity,
    headSha: input.snapshot.headSha,
    observedCommandVersion: resolvedProfile.observedCommandVersion,
    argvDigest: resolvedProfile.argvDigest,
    sandbox: {
      kind: "docker_container",
      digest: resolvedProfile.sandboxDigest,
      platform: "linux-arm64",
      imageDigest: resolvedProfile.container.imageDigest,
      engineClientVersion: resolvedProfile.container.engineClientVersion,
      engineServerVersion: resolvedProfile.container.engineServerVersion,
      sourceTreeSha: resolvedProfile.container.sourceTreeSha,
      sourceArchiveSha256: resolvedProfile.container.sourceArchiveSha256,
      lockfileSha256: resolvedProfile.container.lockfileSha256,
      manifestsSha256: resolvedProfile.container.manifestsSha256,
      dependencySnapshotSha256: executed.dependencySnapshotSha256,
      dependencyPreparationNetwork: "registry_for_pinned_manifests_only",
      verificationOutboundNetworkDenied: true,
      privateLoopback: true,
      hostFilesystemIsolated: true,
      testSummary: {
        passed: executed.testSummary.passed,
        failed: executed.testSummary.failed,
        skipped: executed.testSummary.skipped,
      },
    },
    startedAt,
    completedAt: input.now(),
    ...(executed.process.code === null ? {} : { exitCode: executed.process.code }),
    ...(executed.process.signal ? { signal: executed.process.signal } : {}),
    timedOut: executed.process.timedOut,
    outputLimitExceeded: executed.process.outputLimitExceeded,
    passed: complete && executed.process.code === 0 && executed.testSummary.failed === 0,
    complete,
    stdout: executed.process.stdout,
    stderr: executed.process.stderr,
  };
}

function severityRank(severity: ReviewFindingV1["severity"]) {
  return { critical: 0, high: 1, medium: 2, low: 3 }[severity];
}

function orderedFindings(findings: readonly ReviewFindingV1[]) {
  return [...findings].sort(
    (left, right) =>
      severityRank(left.severity) - severityRank(right.severity) ||
      (left.path ?? "").localeCompare(right.path ?? "") ||
      (left.line ?? 0) - (right.line ?? 0) ||
      left.id.localeCompare(right.id),
  );
}

function assertAnalysis(analysis: ReviewAnalysisV1) {
  assertSchema(REVIEW_ANALYSIS_V1_SCHEMA, analysis, "analysis");
  assertBoundedText(analysis.repositoryIdentity, "Review analysis repository identity", 4_096);
  if (!SHA_PATTERN.test(analysis.headSha)) throw new Error("Review analysis head SHA is invalid.");
  assertBoundedText(analysis.summary, "Review analysis summary", 20_000);
  if (analysis.findings.length > 500) throw new Error("Review analysis exceeds 500 findings.");
  for (const finding of analysis.findings) {
    assertBoundedText(finding.id, "Finding id", 200);
    assertBoundedText(finding.title, "Finding title", 1_000);
    assertBoundedText(finding.body, "Finding body", 20_000);
    if (finding.path) assertBoundedText(finding.path, "Finding path", 4_096);
    if (finding.line !== undefined && finding.line < 1)
      throw new Error("Finding line must be positive.");
  }
}

function assertVerification(verification: RepositoryVerificationV1) {
  assertSchema(REPOSITORY_VERIFICATION_V1_SCHEMA, verification, "verification");
  if (!SHA_PATTERN.test(verification.headSha)) throw new Error("Verification head SHA is invalid.");
  for (const [label, value] of [
    ["profile", verification.profile.digest],
    ["argv", verification.argvDigest],
    ["sandbox", verification.sandbox.digest],
    ["stdout", verification.stdout.digest],
    ["stderr", verification.stderr.digest],
  ] as const) {
    if (!/^[a-f0-9]{64}$/u.test(value)) throw new Error(`Verification ${label} digest is invalid.`);
  }
  if (
    !Number.isFinite(Date.parse(verification.startedAt)) ||
    !Number.isFinite(Date.parse(verification.completedAt))
  ) {
    throw new Error("Verification timestamps are invalid.");
  }
  if (verification.passed && (!verification.complete || verification.exitCode !== 0)) {
    throw new Error("Verification cannot pass without a complete zero-exit command receipt.");
  }
  if (verification.complete && (verification.timedOut || verification.outputLimitExceeded)) {
    throw new Error("Verification completeness conflicts with its bounded execution receipt.");
  }
  if (verification.sandbox.kind === "macos_sandbox_exec") {
    if (!verification.sandbox.networkDenied || !verification.sandbox.userFilesIsolated) {
      throw new Error("Native verification sandbox receipt is incomplete.");
    }
  } else {
    for (const value of [
      verification.sandbox.sourceArchiveSha256,
      verification.sandbox.lockfileSha256,
      verification.sandbox.manifestsSha256,
      verification.sandbox.dependencySnapshotSha256,
    ]) {
      if (!/^[a-f0-9]{64}$/u.test(value)) {
        throw new Error("Container verification provenance digest is invalid.");
      }
    }
    if (
      !verification.sandbox.imageDigest.startsWith("sha256:") ||
      verification.sandbox.testSummary.passed < 0 ||
      verification.sandbox.testSummary.failed < 0 ||
      verification.sandbox.testSummary.skipped < 0 ||
      (verification.passed && verification.sandbox.testSummary.failed !== 0)
    ) {
      throw new Error("Container verification execution receipt is invalid.");
    }
  }
}

export function renderReviewPackage(input: {
  snapshot: PullRequestSnapshotV1;
  verification: RepositoryVerificationV1;
  analysis: ReviewAnalysisV1;
}) {
  assertSnapshot(input.snapshot);
  assertVerification(input.verification);
  assertAnalysis(input.analysis);
  if (
    input.snapshot.headSha !== input.verification.headSha ||
    input.snapshot.headSha !== input.analysis.headSha ||
    canonicalRepositoryIdentity(input.snapshot.repositoryIdentity) !==
      canonicalRepositoryIdentity(input.verification.repositoryIdentity) ||
    canonicalRepositoryIdentity(input.snapshot.repositoryIdentity) !==
      canonicalRepositoryIdentity(input.analysis.repositoryIdentity)
  ) {
    throw new Error("Review evidence refers to different repositories or heads.");
  }
  const checks = [...input.snapshot.checks].sort((left, right) =>
    left.name.localeCompare(right.name),
  );
  const findings = orderedFindings(input.analysis.findings);
  const blockers = [
    ...(input.snapshot.state !== "open" ? ["Pull request is not open."] : []),
    ...(input.snapshot.draft ? ["Pull request is still a draft."] : []),
    ...(!input.snapshot.filesComplete ? ["Pull request file enumeration is incomplete."] : []),
    ...(!input.snapshot.checksComplete ? ["Pull request check enumeration is incomplete."] : []),
    ...checks
      .filter((check) => check.required && check.state !== "passed")
      .map((check) => `Required check ${check.name} is ${check.state}.`),
    ...(!input.verification.complete ? ["Repository verification is incomplete."] : []),
    ...(input.verification.complete && !input.verification.passed
      ? ["Repository verification failed."]
      : []),
    ...(input.analysis.browserEvidenceRequired
      ? [
          "Required browser evidence is missing; no registered browser evidence receipt was supplied.",
        ]
      : []),
  ].sort();
  const reviewPackage: ReviewPackageV1 = {
    version: 1,
    repositoryIdentity: canonicalRepositoryIdentity(input.snapshot.repositoryIdentity),
    pullRequestNumber: input.snapshot.pullRequestNumber,
    headSha: input.snapshot.headSha,
    readyForHumanDecision: blockers.length === 0,
    blockers,
    checks,
    verification: input.verification,
    analysis: { ...input.analysis, findings },
    findings,
  };
  const markdown = [
    `# Review package for PR #${reviewPackage.pullRequestNumber}`,
    "",
    `Head: \`${reviewPackage.headSha}\``,
    `Ready for human decision: ${reviewPackage.readyForHumanDecision ? "yes" : "no"}`,
    "",
    "## Verification",
    "",
    `${input.verification.passed ? "Passed" : "Did not pass"} with ${input.verification.profile.id}@${input.verification.profile.version}.`,
    "",
    "## Blockers",
    "",
    ...(blockers.length ? blockers.map((item) => `- ${item}`) : ["- None"]),
    "",
    "## Findings",
    "",
    ...(findings.length
      ? findings.map(
          (finding) =>
            `- **${finding.severity.toUpperCase()} — ${finding.title.replace(/[\r\n]/gu, " ")}**${finding.path ? ` (${finding.path}${finding.line ? `:${finding.line}` : ""})` : ""}: ${finding.body.replace(/[\r\n]+/gu, " ")}`,
        )
      : ["- None"]),
    "",
    "## Analysis summary",
    "",
    input.analysis.summary,
  ].join("\n");
  if (Buffer.byteLength(markdown) > 512 * 1_024) {
    throw new Error("Rendered review package exceeds the installed diagnostic byte limit.");
  }
  return { reviewPackage, markdown };
}

export function createReviewActionRegistrations(
  dependencies: ReviewActionDependencies,
): readonly WorkflowActionRegistration[] {
  const now = dependencies.now ?? (() => new Date().toISOString());
  const dockerAdapter = createDockerVerificationAdapter(dependencies.verificationContainerHost);
  const pullRequestDefinition = capability("pull_request.snapshot");
  const verificationDefinition = capability("repository.verification");
  const packageDefinition = capability("review_package.render");
  const registration = (
    definition: WorkflowActionCapabilityDefinition,
    execute: WorkflowActionRegistration["execute"],
    lifecycle: Pick<WorkflowActionRegistration, "recover" | "cancel"> = {},
  ): WorkflowActionRegistration => ({
    definition,
    resolve: async (input) => await resolveAction(definition, dependencies, dockerAdapter, input),
    execute,
    ...lifecycle,
  });
  return [
    registration(pullRequestDefinition, async ({ inputs, resolvedAction }) => {
      const request = inputs as {
        integrationId: string;
        repositoryId: string;
        pullRequestNumber: number;
        expectedHeadSha?: string;
      };
      if (request.expectedHeadSha && !SHA_PATTERN.test(request.expectedHeadSha))
        throw new Error("Expected head SHA is invalid.");
      const snapshot = await dependencies.pullRequests.snapshot(request);
      assertSnapshot(snapshot);
      if (
        snapshot.integrationId !== request.integrationId ||
        snapshot.repositoryId !== request.repositoryId ||
        snapshot.pullRequestNumber !== request.pullRequestNumber ||
        (request.expectedHeadSha !== undefined && snapshot.headSha !== request.expectedHeadSha)
      ) {
        throw new Error(
          "Authenticated pull request snapshot does not match the bound request identity.",
        );
      }
      const context = await dependencies.repositories.resolve({
        contextId: resolvedAction.context.contextId,
        contextRevisionId: resolvedAction.context.contextRevisionId,
      });
      if (
        !sameContext(
          {
            workflowId: "resolved-action",
            inputs: {},
            execution: {
              contextId: resolvedAction.context.contextId,
              contextRevisionId: resolvedAction.context.contextRevisionId,
              providerInstanceId: "resolved-action",
              runtimeMode: "approval-required",
            },
          },
          context,
        ) ||
        canonicalRepositoryIdentity(context.repositoryIdentity) !==
          canonicalRepositoryIdentity(snapshot.repositoryIdentity) ||
        !(await dependencies.repositories.hasCommit(context, snapshot.baseSha)) ||
        !(await dependencies.repositories.hasCommit(context, snapshot.headSha))
      ) {
        throw new Error(
          "Local repository context cannot corroborate the pull request base and head.",
        );
      }
      return {
        status: "succeeded",
        summary: `Pinned pull request #${snapshot.pullRequestNumber} at ${snapshot.headSha}.`,
        outputs: { snapshot },
        evidence: [
          {
            kind: "pull_request.snapshot.v1",
            value: { snapshotDigest: digest(snapshot), provenance: snapshot.provenance },
          },
        ],
      };
    }),
    registration(
      verificationDefinition,
      async ({ inputs, resolvedAction, runId, attemptFence }) => {
        const snapshot = (inputs as { snapshot: PullRequestSnapshotV1 }).snapshot;
        assertSnapshot(snapshot);
        const context = await dependencies.repositories.resolve({
          contextId: resolvedAction.context.contextId,
          contextRevisionId: resolvedAction.context.contextRevisionId,
        });
        const verification =
          resolvedAction.profile?.profile.sandbox.kind === "docker_container"
            ? await runContainerVerification({
                snapshot,
                resolvedAction,
                context,
                dockerAdapter,
                runId,
                attemptFence,
                now,
              })
            : await runNativeVerification({ snapshot, resolvedAction, context, now });
        const postContext = await dependencies.repositories.resolve({
          contextId: resolvedAction.context.contextId,
          contextRevisionId: resolvedAction.context.contextRevisionId,
        });
        if (
          postContext.hostId !== resolvedAction.context.hostId ||
          postContext.contextId !== resolvedAction.context.contextId ||
          postContext.contextRevisionId !== resolvedAction.context.contextRevisionId ||
          canonicalRepositoryIdentity(postContext.repositoryIdentity) !==
            canonicalRepositoryIdentity(snapshot.repositoryIdentity) ||
          postContext.headSha !== snapshot.headSha ||
          !postContext.clean
        ) {
          throw new Error("Verification changed or escaped its exact clean repository context.");
        }
        assertVerification(verification);
        return {
          status: verification.complete ? "succeeded" : "unknown_completion",
          summary: verification.passed
            ? "Repository verification passed."
            : verification.complete
              ? "Repository verification completed with failures."
              : "Repository verification completion is unknown.",
          outputs: { verification },
          artifacts: [
            {
              kind: "structured_output",
              name: "repository-verification-v1.json",
              mediaType: "application/json",
              content: canonicalWorkflowJson(verification),
              digest: digest(verification),
            },
          ],
        };
      },
      {
        recover: async () => {
          const installed = WORKFLOW_ACTION_PROFILES.find(
            (candidate) => candidate.sandbox.kind === "docker_container",
          );
          if (installed && isContainerProfile(installed)) await dockerAdapter.recover(installed);
        },
        cancel: async ({ runId, attemptFence, profile }) => {
          if (isContainerProfile(profile)) {
            await dockerAdapter.cancel(profile, `${runId}:${attemptFence}`);
          }
        },
      },
    ),
    registration(
      packageDefinition,
      async ({ inputs, stepId, version, resolvedAction, sourceExecutions }) => {
        const analysisBinding = version.executable.dataBindings.find(
          (binding) =>
            binding.target.kind === "step_input" &&
            binding.target.stepId === stepId &&
            binding.target.inputId === "analysis",
        );
        if (!analysisBinding || analysisBinding.source.kind !== "step_output") {
          throw new Error("Review analysis is not bound from an actual agent step.");
        }
        const analysis = (inputs as { analysis: ReviewAnalysisV1 }).analysis;
        const sourceExecution = sourceExecutions[analysisBinding.source.stepId];
        if (
          !sourceExecution ||
          sourceExecution.contextId !== resolvedAction.context.contextId ||
          sourceExecution.contextRevisionId !== analysis.headSha
        ) {
          throw new Error(
            "Review analysis applicability does not match its trusted source-agent execution.",
          );
        }
        const rendered = renderReviewPackage(
          inputs as {
            snapshot: PullRequestSnapshotV1;
            verification: RepositoryVerificationV1;
            analysis: ReviewAnalysisV1;
          },
        );
        return {
          status: "succeeded",
          summary: rendered.reviewPackage.readyForHumanDecision
            ? "Review package is ready for a human decision."
            : "Review package is incomplete and records explicit blockers.",
          outputs: rendered,
          artifacts: [
            {
              kind: "structured_output",
              name: "review-package-v1.json",
              mediaType: "application/json",
              content: canonicalWorkflowJson(rendered.reviewPackage),
              digest: digest(rendered.reviewPackage),
            },
            {
              kind: "markdown",
              name: "review-package-v1.md",
              mediaType: "text/markdown",
              content: rendered.markdown,
              digest: createHash("sha256").update(rendered.markdown).digest("hex"),
            },
          ],
        };
      },
    ),
  ];
}
