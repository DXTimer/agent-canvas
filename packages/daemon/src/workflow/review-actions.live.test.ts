import { homedir as userHome } from "node:os";
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import {
  canonicalWorkflowJson,
  workflowExecutableDigest,
  type WorkflowExecutionVersionSnapshot,
} from "@agent-canvas/shared";
import { canonicalRepositoryIdentity } from "../projects/repository-identity";
import { createDockerVerificationAdapter } from "./docker-verification";
import {
  AGENT_CANVAS_CONTAINER_VERIFICATION_PROFILE,
  AGENT_CANVAS_PR20_CONTAINER_VERIFICATION_PROFILE,
} from "./execution-dependencies";
import { createReviewActionRegistrations } from "./review-actions";
import type { PullRequestSnapshotV1 } from "./review-action-contracts";

const enabled = process.env.AGENT_CANVAS_REVIEW_ACTION_LIVE === "1";
const githubEnabled = process.env.AGENT_CANVAS_REVIEW_GITHUB_LIVE === "1";
const executablePath = `${userHome()}/.codex/workflow-runtimes/bun/1.3.9/bun-darwin-aarch64/bun`;
const dockerExecutablePath = `${userHome()}/.local/bin/docker`;
const dockerSocketPath = `${userHome()}/.orbstack/run/docker.sock`;
const PR20_HEAD_SHA = "dcc75efd4e577e8dedf04a85fc247ff037146f4b";

function gitAt(cwd: string, ...args: string[]) {
  return execFileSync("/usr/bin/git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function git(...args: string[]) {
  return gitAt(process.cwd(), ...args);
}

test.skipIf(!enabled)(
  "executes the full pinned Agent Canvas suite in an isolated Linux container",
  async () => {
    const requestedProfileVersion = process.env.AGENT_CANVAS_REVIEW_PROFILE_VERSION ?? "2";
    if (requestedProfileVersion !== "2" && requestedProfileVersion !== "3") {
      throw new Error("Live review verification permits only installed profile versions 2 or 3.");
    }
    const profile =
      requestedProfileVersion === "3"
        ? AGENT_CANVAS_PR20_CONTAINER_VERIFICATION_PROFILE
        : AGENT_CANVAS_CONTAINER_VERIFICATION_PROFILE;
    const targetRoot =
      requestedProfileVersion === "3" ? process.env.AGENT_CANVAS_REVIEW_TARGET_ROOT : process.cwd();
    if (!targetRoot) {
      throw new Error("Historical profile verification requires AGENT_CANVAS_REVIEW_TARGET_ROOT.");
    }
    expect(gitAt(targetRoot, "status", "--porcelain")).toBe("");
    const headSha = gitAt(targetRoot, "rev-parse", "HEAD");
    if (requestedProfileVersion === "3" && headSha !== PR20_HEAD_SHA) {
      throw new Error("Historical profile version 3 is reserved for the exact PR #20 head.");
    }
    const repositoryIdentity = canonicalRepositoryIdentity(
      gitAt(targetRoot, "remote", "get-url", "origin"),
    );
    if (profile.sandbox.kind !== "docker_container" || profile.toolchain.kind !== "oci_image") {
      throw new Error("Container verification profile is not installed.");
    }
    const containerHost = {
      engineExecutablePath: dockerExecutablePath,
      engineSocketPath: dockerSocketPath,
    };
    const isolation = await createDockerVerificationAdapter(containerHost).probeIsolation({
      profile,
      rootPath: targetRoot,
      headSha,
    });
    expect(isolation.success.code).toBe(0);
    expect(isolation.timeout.timedOut).toBe(true);
    expect(isolation.cancellation.code).not.toBe(0);
    const registrations = createReviewActionRegistrations({
      repositories: {
        resolve: async () => {
          return {
            hostId: "local",
            contextId: "live-context",
            contextRevisionId: headSha,
            rootPath: targetRoot,
            repositoryIdentity,
            headSha: gitAt(targetRoot, "rev-parse", "HEAD"),
            clean: gitAt(targetRoot, "status", "--porcelain", "--untracked-files=all") === "",
          };
        },
        hasCommit: async () => true,
      },
      pullRequests: {
        snapshot: async () => {
          throw new Error("pull request adapter is not used by verification acceptance");
        },
      },
      verificationExecutablePath: executablePath,
      verificationContainerHost: containerHost,
    });
    const registration = registrations.find(
      (candidate) => candidate.definition.capabilityId === "repository.verification",
    )!;
    const step = {
      id: "verify",
      title: "Verify",
      kind: "action" as const,
      capability: { capabilityId: "repository.verification", version: 1 },
      profile: { id: "agent-canvas.verify-workflow", version: profile.version },
      dependsOn: [] as string[],
      dependencyJoin: "all" as const,
      inputPorts: [],
      outputPorts: [],
    };
    const executable = {
      documentSchemaVersion: 2 as const,
      title: "Live verification",
      triggers: [{ id: "manual", kind: "manual" as const }],
      inputs: [],
      outputs: [],
      steps: [step],
      dataBindings: [],
      policies: { failureMode: "fail_fast" as const },
    };
    const version = {
      workflowId: "live-review-action",
      version: 1,
      digest: workflowExecutableDigest(executable),
      sourceDraftRevision: 1,
      executableSnapshot: canonicalWorkflowJson(executable),
      executable,
    } satisfies WorkflowExecutionVersionSnapshot;
    const resolvedAction = await registration.resolve({
      request: {
        workflowId: "live-review-action",
        inputs: {},
        execution: {
          contextId: "live-context",
          contextRevisionId: headSha,
          providerInstanceId: "provider-acceptance",
          runtimeMode: "approval-required",
        },
      },
      step,
      version,
      runPurpose: "manual",
    });
    const snapshot: PullRequestSnapshotV1 = {
      version: 1,
      integrationId: "acceptance-only",
      repositoryId: "DXTimer/agent-canvas",
      repositoryIdentity,
      pullRequestNumber: 1,
      title: "Local verification acceptance",
      url: "https://github.com/DXTimer/agent-canvas",
      state: "open",
      draft: false,
      baseSha: headSha,
      headSha,
      files: [],
      checks: [],
      filesComplete: true,
      checksComplete: true,
      observedAt: new Date().toISOString(),
      provenance: {
        adapterId: "acceptance-only",
        adapterVersion: 1,
        installationBindingId: "acceptance-only",
      },
    };
    const result = await registration.execute({
      runId: "live-run",
      stepId: "verify",
      attempt: 1,
      attemptFence: "live-fence",
      inputs: { snapshot },
      version,
      resolvedAction,
      sourceExecutions: {},
    });
    expect(result.status).toBe("succeeded");
    expect(result.outputs.verification).toMatchObject({
      passed: true,
      complete: true,
      headSha,
      observedCommandVersion: "1.3.9",
      profile: { id: "agent-canvas.verify-workflow", version: profile.version },
      sandbox: {
        kind: "docker_container",
        platform: "linux-arm64",
        imageDigest: "sha256:d4b9a28002d76d68fa01d8b7b8561cb401e5e0953045feaf22ab7c4465afd4c6",
        dependencyPreparationNetwork: "registry_for_pinned_manifests_only",
        verificationOutboundNetworkDenied: true,
        privateLoopback: true,
        hostFilesystemIsolated: true,
        testSummary:
          requestedProfileVersion === "2" ? { passed: 168, failed: 0, skipped: 9 } : { failed: 0 },
      },
    });
    const acceptanceArtifactPath = process.env.AGENT_CANVAS_REVIEW_ACCEPTANCE_ARTIFACT;
    if (acceptanceArtifactPath) {
      writeFileSync(
        acceptanceArtifactPath,
        `${canonicalWorkflowJson(result.outputs.verification)}\n`,
        { flag: "wx", mode: 0o600 },
      );
    }
    expect(gitAt(targetRoot, "rev-parse", "HEAD")).toBe(headSha);
    expect(gitAt(targetRoot, "status", "--porcelain", "--untracked-files=all")).toBe("");
  },
  20 * 60 * 1_000,
);

test.skipIf(!githubEnabled)(
  "reads and locally corroborates a preexisting pull request through the real GitHub provider",
  async () => {
    expect(git("status", "--porcelain")).toBe("");
    const repositoryIdentity = canonicalRepositoryIdentity(git("remote", "get-url", "origin"));
    const raw = JSON.parse(
      execFileSync(
        "/opt/homebrew/bin/gh",
        [
          "pr",
          "view",
          "20",
          "--repo",
          "DXTimer/agent-canvas",
          "--json",
          "number,title,url,state,isDraft,baseRefOid,headRefOid,changedFiles,files,statusCheckRollup",
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      ),
    ) as {
      number: number;
      title: string;
      url: string;
      state: "OPEN" | "CLOSED" | "MERGED";
      isDraft: boolean;
      baseRefOid: string;
      headRefOid: string;
      changedFiles: number;
      files: Array<{
        path: string;
        changeType: "ADDED" | "MODIFIED" | "DELETED" | "RENAMED";
        additions: number;
        deletions: number;
      }>;
      statusCheckRollup: unknown[];
    };
    const snapshot: PullRequestSnapshotV1 = {
      version: 1,
      integrationId: "github-gh-cli-keyring-live",
      repositoryId: "DXTimer/agent-canvas",
      repositoryIdentity,
      pullRequestNumber: raw.number,
      title: raw.title,
      url: raw.url,
      state: raw.state === "OPEN" ? "open" : "closed",
      draft: raw.isDraft,
      baseSha: raw.baseRefOid,
      headSha: raw.headRefOid,
      files: raw.files.map((file) => ({
        path: file.path,
        status: {
          ADDED: "added" as const,
          MODIFIED: "modified" as const,
          DELETED: "removed" as const,
          RENAMED: "renamed" as const,
        }[file.changeType],
        additions: file.additions,
        deletions: file.deletions,
      })),
      checks: [],
      filesComplete: raw.files.length === raw.changedFiles,
      checksComplete: raw.statusCheckRollup.length === 0,
      observedAt: new Date().toISOString(),
      provenance: {
        adapterId: "github.gh-cli.read-only-live-harness",
        adapterVersion: 1,
        installationBindingId: "gh-keyring-active-account",
      },
    };
    const context = {
      hostId: "local",
      contextId: "github-live-context",
      rootPath: process.cwd(),
      repositoryIdentity,
      headSha: git("rev-parse", "HEAD"),
      clean: true,
    };
    const registrations = createReviewActionRegistrations({
      repositories: {
        resolve: async () => context,
        hasCommit: async (_context, sha) => {
          try {
            git("cat-file", "-e", `${sha}^{commit}`);
            return true;
          } catch {
            return false;
          }
        },
      },
      pullRequests: {
        snapshot: async ({ integrationId, repositoryId, pullRequestNumber }) => {
          expect({ integrationId, repositoryId, pullRequestNumber }).toEqual({
            integrationId: snapshot.integrationId,
            repositoryId: snapshot.repositoryId,
            pullRequestNumber: 20,
          });
          return snapshot;
        },
      },
      verificationExecutablePath: executablePath,
    });
    const registration = registrations.find(
      (candidate) => candidate.definition.capabilityId === "pull_request.snapshot",
    )!;
    const step = {
      id: "snapshot",
      title: "Snapshot",
      kind: "action" as const,
      capability: { capabilityId: "pull_request.snapshot", version: 1 },
      dependsOn: [] as string[],
      dependencyJoin: "all" as const,
      inputPorts: [],
      outputPorts: [],
    };
    const executable = {
      documentSchemaVersion: 2 as const,
      title: "GitHub live snapshot",
      triggers: [{ id: "manual", kind: "manual" as const }],
      inputs: [],
      outputs: [],
      steps: [step],
      dataBindings: [],
      policies: { failureMode: "fail_fast" as const },
    };
    const version = {
      workflowId: "github-live-snapshot",
      version: 1,
      digest: workflowExecutableDigest(executable),
      sourceDraftRevision: 1,
      executableSnapshot: canonicalWorkflowJson(executable),
      executable,
    } satisfies WorkflowExecutionVersionSnapshot;
    const resolvedAction = await registration.resolve({
      request: {
        workflowId: "github-live-snapshot",
        inputs: {},
        execution: {
          contextId: context.contextId,
          providerInstanceId: "provider-acceptance",
          runtimeMode: "approval-required",
        },
      },
      step,
      version,
      runPurpose: "manual",
    });
    const result = await registration.execute({
      runId: "github-live-run",
      stepId: step.id,
      attempt: 1,
      attemptFence: "github-live-fence",
      inputs: {
        integrationId: snapshot.integrationId,
        repositoryId: snapshot.repositoryId,
        pullRequestNumber: snapshot.pullRequestNumber,
        expectedHeadSha: snapshot.headSha,
      },
      version,
      resolvedAction,
      sourceExecutions: {},
    });
    expect(result.status).toBe("succeeded");
    expect(result.outputs.snapshot).toMatchObject({
      pullRequestNumber: 20,
      headSha: "dcc75efd4e577e8dedf04a85fc247ff037146f4b",
      baseSha: "b6c2456ceb856083d2c2d35aa8139db34dfa9b41",
      filesComplete: true,
      checksComplete: true,
    });
  },
  60_000,
);
