import { createHash } from "node:crypto";
import { canonicalRepositoryIdentity } from "../projects/repository-identity";
import { stableId } from "../system/ids";

export const CANONICAL_PROJECT_IDENTITY_MIGRATION_ID = "2026-08-21-canonical-project-identities-v1";

type MigrationStatement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type ProjectIdentityMigrationDatabase = {
  exec(sql: string): unknown;
  prepare(sql: string): MigrationStatement;
};

type ProjectRow = {
  id: string;
  name: string;
  repo_url: string | null;
  default_branch: string;
  created_at: string;
};

type DeploymentRow = {
  id: string;
  project_id: string;
  host_id: string;
  context_id: string;
  path: string;
  branch: string;
  commit_sha: string;
  dirty: number;
  worktrees: number;
  synced_at: string;
};

type JsonColumnRow = Record<string, unknown> & { id: string };

function hasUsableCloneTransport(repoUrl: string) {
  return repoUrl.includes("://") || /^(?:[^@\s/]+@)?[^:\s/]+:.+$/u.test(repoUrl);
}

function canonicalRemoteIdentity(repoUrl: string) {
  const trimmed = repoUrl.trim();
  if (
    !trimmed ||
    trimmed.startsWith("/") ||
    /^[a-z]:[\\/]/iu.test(trimmed) ||
    /^file:/iu.test(trimmed)
  ) {
    return undefined;
  }
  const identity = canonicalRepositoryIdentity(trimmed);
  return /^https:\/\/[^/]+\/.+\.git$/iu.test(identity) ? identity : undefined;
}

function projectPreference(left: ProjectRow, right: ProjectRow, identity: string) {
  const canonicalId = stableId(`project:${identity}`);
  const transportRank = (row: ProjectRow) => {
    const repoUrl = row.repo_url ?? "";
    if (/^https:\/\//iu.test(repoUrl)) return 0;
    if (hasUsableCloneTransport(repoUrl)) return 1;
    return 2;
  };
  const score = (row: ProjectRow) => [
    row.id === canonicalId ? 0 : 1,
    transportRank(row),
    row.created_at,
    row.id,
  ];
  const leftScore = score(left);
  const rightScore = score(right);
  for (let index = 0; index < leftScore.length; index += 1) {
    const delta = String(leftScore[index]).localeCompare(String(rightScore[index]));
    if (delta !== 0) return delta;
  }
  return 0;
}

function stableJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableJsonValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, stableJsonValue(item)]),
  );
}

function requestHash(request: unknown) {
  return createHash("sha256")
    .update(JSON.stringify(stableJsonValue(request)))
    .digest("hex");
}

function deploymentPreference(
  left: DeploymentRow,
  right: DeploymentRow,
  canonicalProjectId: string,
  canonicalDeploymentId: string,
) {
  const syncedDelta = right.synced_at.localeCompare(left.synced_at);
  if (syncedDelta !== 0) return syncedDelta;
  const leftCanonical =
    left.project_id === canonicalProjectId && left.id === canonicalDeploymentId ? 0 : 1;
  const rightCanonical =
    right.project_id === canonicalProjectId && right.id === canonicalDeploymentId ? 0 : 1;
  if (leftCanonical !== rightCanonical) return leftCanonical - rightCanonical;
  return left.id.localeCompare(right.id);
}

function remapTopLevelProjectId(value: unknown, aliases: Map<string, string>) {
  if (typeof value !== "string") return value;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") return value;
    const record = parsed as Record<string, unknown>;
    if (typeof record.projectId !== "string") return value;
    const projectId = aliases.get(record.projectId);
    if (!projectId || projectId === record.projectId) return value;
    return JSON.stringify({ ...record, projectId });
  } catch {
    return value;
  }
}

function remapJsonColumns(
  db: ProjectIdentityMigrationDatabase,
  table: "sessions" | "objects",
  columns: string[],
  aliases: Map<string, string>,
) {
  const rows = db
    .prepare(`SELECT id, ${columns.join(", ")} FROM ${table}`)
    .all() as JsonColumnRow[];
  for (const row of rows) {
    const values = columns.map((column) => remapTopLevelProjectId(row[column], aliases));
    if (columns.every((column, index) => values[index] === row[column])) continue;
    db.prepare(
      `UPDATE ${table} SET ${columns.map((column) => `${column} = ?`).join(", ")} WHERE id = ?`,
    ).run(...values, row.id);
  }
}

function remapSessionLaunchRequests(
  db: ProjectIdentityMigrationDatabase,
  aliases: Map<string, string>,
) {
  const rows = db
    .prepare("SELECT id, request_json FROM session_launch_operations")
    .all() as JsonColumnRow[];
  for (const row of rows) {
    const requestJson = remapTopLevelProjectId(row.request_json, aliases);
    if (requestJson === row.request_json || typeof requestJson !== "string") continue;
    const request = JSON.parse(requestJson) as unknown;
    db.prepare(
      "UPDATE session_launch_operations SET request_json = ?, request_hash = ? WHERE id = ?",
    ).run(requestJson, requestHash(request), row.id);
  }
}

function remapRepositoryKeys(
  db: ProjectIdentityMigrationDatabase,
  table: "session_launch_operations" | "workspace_cleanup_operations",
  aliases: Map<string, string>,
) {
  const rows = db.prepare(`SELECT id, host_id, repository_key FROM ${table}`).all() as Array<{
    id: string;
    host_id: string;
    repository_key: string;
  }>;
  for (const row of rows) {
    const prefix = `${row.host_id}:`;
    if (!row.repository_key.startsWith(prefix)) continue;
    const suffix = row.repository_key.slice(prefix.length);
    const canonicalSuffix = aliases.get(suffix) ?? canonicalRemoteIdentity(suffix) ?? suffix;
    const repositoryKey = `${prefix}${canonicalSuffix}`;
    if (repositoryKey === row.repository_key) continue;
    db.prepare(`UPDATE ${table} SET repository_key = ? WHERE id = ?`).run(repositoryKey, row.id);
  }
}

/**
 * Promotes transport-specific Git project identities to a canonical HTTPS ID.
 * Legacy project rows remain as compatibility aliases, but durable references
 * converge on the canonical row.
 */
export function migrateCanonicalProjectIdentities(db: ProjectIdentityMigrationDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS daemon_schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);
  if (
    db
      .prepare("SELECT id FROM daemon_schema_migrations WHERE id = ? LIMIT 1")
      .get(CANONICAL_PROJECT_IDENTITY_MIGRATION_ID)
  ) {
    return;
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    const projects = db.prepare("SELECT * FROM projects ORDER BY id").all() as ProjectRow[];
    const groups = new Map<string, ProjectRow[]>();
    for (const project of projects) {
      if (!project.repo_url) continue;
      const identity = canonicalRemoteIdentity(project.repo_url);
      if (!identity) continue;
      const group = groups.get(identity) ?? [];
      group.push(project);
      groups.set(identity, group);
    }

    const aliases = new Map<string, string>();
    const canonicalProjects = new Map<string, ProjectRow>();
    for (const [identity, group] of groups) {
      const canonicalId = stableId(`project:${identity}`);
      const collision = projects.find(
        (project) =>
          project.id === canonicalId && !group.some((candidate) => candidate.id === project.id),
      );
      if (collision) {
        throw new Error(`Canonical project ID collision for ${identity}`);
      }
      const preferred = [...group].sort((left, right) =>
        projectPreference(left, right, identity),
      )[0];
      const preferredRepoUrl = preferred.repo_url as string;
      const cloneUrl = hasUsableCloneTransport(preferredRepoUrl) ? preferredRepoUrl : identity;
      canonicalProjects.set(identity, { ...preferred, id: canonicalId, repo_url: cloneUrl });
      for (const project of group) aliases.set(project.id, canonicalId);
      aliases.set(canonicalId, canonicalId);
    }

    for (const project of canonicalProjects.values()) {
      db.prepare(
        `
          INSERT INTO projects (id, name, repo_url, default_branch, created_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET repo_url = excluded.repo_url
        `,
      ).run(project.id, project.name, project.repo_url, project.default_branch, project.created_at);
    }

    const deployments = db.prepare("SELECT * FROM project_deployments").all() as DeploymentRow[];
    const affectedDeployments = deployments.filter((deployment) =>
      aliases.has(deployment.project_id),
    );
    const unaffectedDeploymentIds = new Set(
      deployments
        .filter((deployment) => !aliases.has(deployment.project_id))
        .map((deployment) => deployment.id),
    );
    const deploymentsByCanonicalId = new Map<
      string,
      { canonicalProjectId: string; rows: DeploymentRow[] }
    >();
    for (const deployment of affectedDeployments) {
      const canonicalProjectId = aliases.get(deployment.project_id) as string;
      const canonicalDeploymentId = stableId(
        `deployment:${canonicalProjectId}:${deployment.host_id}:${deployment.context_id}`,
      );
      if (unaffectedDeploymentIds.has(canonicalDeploymentId)) {
        throw new Error(`Canonical project deployment ID collision for ${canonicalDeploymentId}`);
      }
      const entry = deploymentsByCanonicalId.get(canonicalDeploymentId) ?? {
        canonicalProjectId,
        rows: [],
      };
      entry.rows.push(deployment);
      deploymentsByCanonicalId.set(canonicalDeploymentId, entry);
    }
    for (const deployment of affectedDeployments) {
      db.prepare("DELETE FROM project_deployments WHERE id = ?").run(deployment.id);
    }
    for (const [canonicalDeploymentId, entry] of deploymentsByCanonicalId) {
      const latest = [...entry.rows].sort((left, right) =>
        deploymentPreference(left, right, entry.canonicalProjectId, canonicalDeploymentId),
      )[0];
      db.prepare(
        `
          INSERT INTO project_deployments (
            id, project_id, host_id, context_id, path, branch, commit_sha,
            dirty, worktrees, synced_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      ).run(
        canonicalDeploymentId,
        entry.canonicalProjectId,
        latest.host_id,
        latest.context_id,
        latest.path,
        latest.branch,
        latest.commit_sha,
        latest.dirty,
        latest.worktrees,
        latest.synced_at,
      );
    }

    for (const [projectId, canonicalProjectId] of aliases) {
      if (projectId === canonicalProjectId) continue;
      db.prepare("UPDATE context_work_templates SET project_id = ? WHERE project_id = ?").run(
        canonicalProjectId,
        projectId,
      );
      db.prepare("UPDATE context_work_runs SET project_id = ? WHERE project_id = ?").run(
        canonicalProjectId,
        projectId,
      );
    }
    remapJsonColumns(db, "sessions", ["context_snapshot_json"], aliases);
    remapJsonColumns(db, "objects", ["content_json", "metadata_json"], aliases);
    remapSessionLaunchRequests(db, aliases);
    remapRepositoryKeys(db, "session_launch_operations", aliases);
    remapRepositoryKeys(db, "workspace_cleanup_operations", aliases);

    db.prepare(
      "INSERT INTO daemon_schema_migrations (id, applied_at) VALUES (?, CURRENT_TIMESTAMP)",
    ).run(CANONICAL_PROJECT_IDENTITY_MIGRATION_ID);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
