import type { ProjectDeploymentRecord, ProjectRecord } from "@agent-canvas/shared";
import { deploymentFromRow, projectFromRow } from "./records";

type ProjectStoreStatement = {
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): unknown;
};

export type ProjectStoreDatabase = {
  prepare(sql: string): ProjectStoreStatement;
};

export function listExplicitProjects(db: ProjectStoreDatabase) {
  return db
    .prepare("SELECT * FROM projects ORDER BY name ASC")
    .all()
    .map((row) => projectFromRow(row as Record<string, unknown>));
}

export function listExplicitDeployments(db: ProjectStoreDatabase) {
  return db
    .prepare("SELECT * FROM project_deployments ORDER BY project_id ASC, host_id ASC")
    .all()
    .map((row) => deploymentFromRow(row as Record<string, unknown>));
}

export function persistProject(db: ProjectStoreDatabase, project: ProjectRecord) {
  db.prepare(
    `
    INSERT INTO projects (id, name, repo_url, default_branch, created_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      repo_url = excluded.repo_url,
      default_branch = excluded.default_branch
  `,
  ).run(
    project.id,
    project.name,
    project.repoUrl ?? null,
    project.defaultBranch,
    project.createdAt,
  );
}

export function persistDeployment(db: ProjectStoreDatabase, deployment: ProjectDeploymentRecord) {
  db.prepare(
    `
    INSERT INTO project_deployments (id, project_id, host_id, context_id, path, branch, commit_sha, dirty, worktrees, synced_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      path = excluded.path,
      branch = excluded.branch,
      commit_sha = excluded.commit_sha,
      dirty = excluded.dirty,
      worktrees = excluded.worktrees,
      synced_at = excluded.synced_at
  `,
  ).run(
    deployment.id,
    deployment.projectId,
    deployment.hostId,
    deployment.contextId,
    deployment.path,
    deployment.branch,
    deployment.commit,
    deployment.dirty ? 1 : 0,
    deployment.worktrees,
    deployment.syncedAt,
  );
}
