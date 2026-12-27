import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, relative } from "node:path";
import type {
  ProjectDeploymentRecord,
  ProjectRecord,
  SecretKeyRecord,
  SecretSourceRecord,
  SecretsSnapshotResponse,
} from "@agent-canvas/shared";
import { now, stableId } from "../system/ids";
import {
  classifyEnvSource,
  discoverEnvFiles,
  envNameFromFileName,
  gitFileStates,
  parseDotenv,
  secretHash,
  sourceRisk,
} from "./env-files";

type LocalDeploymentSecretScannerOptions = {
  projects: ProjectRecord[];
  deployments: ProjectDeploymentRecord[];
  hostId: string;
  sourceCache: Map<string, SecretSourceRecord>;
  assertLocalPathApproved: (path: string, action: string) => void;
};

export function scanLocalDeploymentSecretsForHost({
  projects,
  deployments,
  hostId,
  sourceCache,
  assertLocalPathApproved,
}: LocalDeploymentSecretScannerOptions): SecretsSnapshotResponse {
  const projectIds = new Set(projects.map((project) => project.id));
  const sources: SecretSourceRecord[] = [];
  const keys: SecretKeyRecord[] = [];
  sourceCache.clear();

  for (const deployment of deployments) {
    if (deployment.hostId !== hostId || !projectIds.has(deployment.projectId)) continue;
    try {
      assertLocalPathApproved(deployment.path, "Secret discovery");
    } catch {
      continue;
    }
    if (!existsSync(deployment.path)) continue;

    const envFiles = discoverEnvFiles(deployment.path);
    const gitStates = gitFileStates(envFiles, deployment.path);

    for (const filePath of envFiles) {
      const fileName = basename(filePath);
      const relativePath = relative(deployment.path, filePath) || fileName;
      const environment = envNameFromFileName(fileName);
      const classification = classifyEnvSource(fileName);
      let parsed: Array<{ key: string; value: string }>;
      let modifiedAt: string | undefined;
      try {
        const stat = statSync(filePath);
        modifiedAt = stat.mtime.toISOString();
        parsed =
          classification.classification === "managed"
            ? parseDotenv(readFileSync(filePath, "utf8"))
            : [];
      } catch {
        continue;
      }
      const gitState = gitStates.get(filePath) ?? {};

      const source: SecretSourceRecord = {
        id: stableId(`secret-source:${deployment.projectId}:${deployment.hostId}:${filePath}`),
        projectId: deployment.projectId,
        hostId: deployment.hostId,
        contextId: deployment.contextId,
        provider: "local-dotenv",
        environment,
        name: environment,
        path: filePath,
        relativePath,
        scannedAt: now(),
        modifiedAt,
        keyCount: parsed.length,
        gitIgnored: gitState.ignored,
        gitTracked: gitState.tracked,
        gitCommitted: gitState.committed,
        classification: classification.classification,
        risk: sourceRisk(classification.classification, gitState),
        reason: classification.reason,
      };
      sources.push(source);
      sourceCache.set(source.id, source);

      if (source.classification !== "managed") continue;
      for (const entry of parsed) {
        keys.push({
          id: stableId(`secret-key:${source.id}:${entry.key}`),
          sourceId: source.id,
          projectId: deployment.projectId,
          hostId: deployment.hostId,
          contextId: deployment.contextId,
          environment,
          key: entry.key,
          valueHash: secretHash(entry.value),
          empty: entry.value.length === 0,
          updatedAt: modifiedAt ?? source.scannedAt,
        });
      }
    }
  }

  return { sources, keys };
}
