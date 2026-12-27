import { join } from "node:path";
import type {
  IgnoreSecretSourceResponse,
  ProjectDeploymentRecord,
  ProjectRecord,
  SecretSourceRecord,
  SecretsSnapshotResponse,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import { appendGitignorePattern } from "./gitignore-file";
import { scanLocalDeploymentSecretsForHost } from "./local-deployment-scanner";

type ProjectSet = {
  projects: ProjectRecord[];
  deployments: ProjectDeploymentRecord[];
};

type LocalSecretsCache = {
  expiresAt: number;
  projectSet: ProjectSet;
  secrets: SecretsSnapshotResponse;
};

const LOCAL_SECRETS_CACHE_MS = 60_000;

export type LocalSecretsServiceOptions = {
  hostId: string;
  refreshProjectSet: () => ProjectSet;
  readProjectSet?: () => ProjectSet;
  assertLocalWritable: (action: string) => void;
  assertLocalPathApproved: (path: string, action: string) => void;
};

export class LocalSecretsService {
  private readonly sourceCache = new Map<string, SecretSourceRecord>();
  private snapshotCache: LocalSecretsCache | null = null;
  constructor(private readonly options: LocalSecretsServiceOptions) {}

  scan(projects: ProjectRecord[], deployments: ProjectDeploymentRecord[]): SecretsSnapshotResponse {
    return scanLocalDeploymentSecretsForHost({
      projects,
      deployments,
      hostId: this.options.hostId,
      sourceCache: this.sourceCache,
      assertLocalPathApproved: this.options.assertLocalPathApproved,
    });
  }

  invalidate() {
    this.snapshotCache = null;
  }

  snapshot(force = false) {
    const timestamp = Date.now();
    if (!force && this.snapshotCache && this.snapshotCache.expiresAt > timestamp) {
      return this.snapshotCache;
    }
    // The scan only needs deployment paths, so it does not pay for a git probe
    // per repo context on top of its own per-env-file git calls.
    const projectSet = (this.options.readProjectSet ?? this.options.refreshProjectSet)();
    const secrets = this.scan(projectSet.projects, projectSet.deployments);
    this.snapshotCache = { expiresAt: timestamp + LOCAL_SECRETS_CACHE_MS, projectSet, secrets };
    return this.snapshotCache;
  }

  ignoreSource(sourceId: string): IgnoreSecretSourceResponse {
    this.options.assertLocalWritable("Secret source ignore");
    const { projectSet, secrets: current } = this.snapshot();
    const source = current.sources.find((candidate) => candidate.id === sourceId);
    if (!source) throw httpError(404, `Unknown secret source: ${sourceId}`);
    if (source.hostId !== this.options.hostId) {
      throw httpError(400, "Only local secret sources can be ignored.");
    }
    if (source.classification !== "managed") {
      throw httpError(400, "Only managed env files can be added to .gitignore.");
    }
    if (source.gitTracked || source.gitCommitted) {
      throw httpError(
        409,
        "This env file is tracked or committed. Stop tracking and rotate secrets before relying on .gitignore.",
      );
    }
    if (source.gitIgnored) return { source, secrets: current };

    const deployment = projectSet.deployments.find(
      (candidate) =>
        candidate.contextId === source.contextId && candidate.hostId === this.options.hostId,
    );
    if (!deployment) throw httpError(404, `Deployment not found for source: ${sourceId}`);
    this.options.assertLocalPathApproved(deployment.path, "Secret .gitignore update");
    appendGitignorePattern(join(deployment.path, ".gitignore"), source.relativePath);

    this.invalidate();
    const next = this.snapshot(true).secrets;
    const updated = next.sources.find((candidate) => candidate.id === sourceId) ?? source;
    return { source: updated, secrets: next };
  }
}
