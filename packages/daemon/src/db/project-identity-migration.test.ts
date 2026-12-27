import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { canonicalRepositoryIdentity } from "../projects/repository-identity";
import { stableId } from "../system/ids";
import {
  CANONICAL_PROJECT_IDENTITY_MIGRATION_ID,
  migrateCanonicalProjectIdentities,
} from "./project-identity-migration";
import { DAEMON_SCHEMA_SQL } from "./schema-definition";
import { initializeDaemonDatabase } from "./schema";

const databases: Database[] = [];

function database() {
  const db = new Database(":memory:");
  databases.push(db);
  db.exec(DAEMON_SCHEMA_SQL);
  return db;
}

function insertProject(
  db: Database,
  project: {
    id: string;
    name: string;
    repoUrl?: string;
    createdAt?: string;
  },
) {
  db.prepare(
    "INSERT INTO projects (id, name, repo_url, default_branch, created_at) VALUES (?, ?, ?, 'main', ?)",
  ).run(
    project.id,
    project.name,
    project.repoUrl ?? null,
    project.createdAt ?? "2026-01-01T00:00:00.000Z",
  );
}

function insertDeployment(
  db: Database,
  deployment: {
    id: string;
    projectId: string;
    contextId: string;
    path: string;
    syncedAt: string;
  },
) {
  db.prepare(
    `
      INSERT INTO project_deployments (
        id, project_id, host_id, context_id, path, branch, commit_sha,
        dirty, worktrees, synced_at
      ) VALUES (?, ?, 'host-1', ?, ?, 'main', 'abc123', 0, 1, ?)
    `,
  ).run(
    deployment.id,
    deployment.projectId,
    deployment.contextId,
    deployment.path,
    deployment.syncedAt,
  );
}

function stableJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableJsonValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, stableJsonValue(item)]),
  );
}

function requestHash(request: unknown) {
  return createHash("sha256")
    .update(JSON.stringify(stableJsonValue(request)))
    .digest("hex");
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

describe("canonical project identity migration", () => {
  test("promotes a lone SSH project while retaining its compatibility row", () => {
    const db = database();
    const sshRemote = "git@github.com:ExampleOrg/sample-project.git";
    const identity = canonicalRepositoryIdentity(sshRemote);
    const sshProjectId = stableId(`project:${sshRemote}`);
    const canonicalProjectId = stableId(`project:${identity}`);
    insertProject(db, { id: sshProjectId, name: "Events", repoUrl: sshRemote });
    insertDeployment(db, {
      id: stableId(`deployment:${sshProjectId}:host-1:context-1`),
      projectId: sshProjectId,
      contextId: "context-1",
      path: "/work/events",
      syncedAt: "2026-08-20T10:00:00.000Z",
    });

    initializeDaemonDatabase(db);

    expect(db.prepare("SELECT id, repo_url FROM projects ORDER BY id").all()).toEqual(
      [
        { id: sshProjectId, repo_url: sshRemote },
        { id: canonicalProjectId, repo_url: sshRemote },
      ].sort((left, right) => left.id.localeCompare(right.id)),
    );
    expect(db.prepare("SELECT id, project_id FROM project_deployments").get()).toEqual({
      id: stableId(`deployment:${canonicalProjectId}:host-1:context-1`),
      project_id: canonicalProjectId,
    });
  });

  test("uses normalized HTTPS as the clone URL for a scheme-less-only project", () => {
    const db = database();
    const schemeLessRemote = "github.com/ExampleOrg/sample.git";
    const identity = canonicalRepositoryIdentity(schemeLessRemote);
    const legacyProjectId = stableId(`project:${schemeLessRemote}`);
    const canonicalProjectId = stableId(`project:${identity}`);
    insertProject(db, {
      id: legacyProjectId,
      name: "Sample",
      repoUrl: schemeLessRemote,
    });
    insertProject(db, {
      id: canonicalProjectId,
      name: "Existing canonical metadata",
      repoUrl: schemeLessRemote,
    });

    migrateCanonicalProjectIdentities(db);

    expect(db.prepare("SELECT repo_url FROM projects WHERE id = ?").get(legacyProjectId)).toEqual({
      repo_url: schemeLessRemote,
    });
    expect(
      db
        .prepare("SELECT name, repo_url, default_branch FROM projects WHERE id = ?")
        .get(canonicalProjectId),
    ).toEqual({
      name: "Existing canonical metadata",
      repo_url: identity,
      default_branch: "main",
    });
  });

  test("rolls back when the canonical ID belongs to an unrelated project", () => {
    const db = database();
    const sshRemote = "git@github.com:ExampleOrg/sample-project.git";
    const identity = canonicalRepositoryIdentity(sshRemote);
    const sshProjectId = stableId(`project:${sshRemote}`);
    const canonicalProjectId = stableId(`project:${identity}`);
    insertProject(db, { id: sshProjectId, name: "SSH project", repoUrl: sshRemote });
    insertProject(db, { id: canonicalProjectId, name: "Unrelated local project" });

    expect(() => migrateCanonicalProjectIdentities(db)).toThrow(
      `Canonical project ID collision for ${identity}`,
    );
    expect(db.prepare("SELECT count(*) AS count FROM projects").get()).toEqual({ count: 2 });
    expect(
      db
        .prepare("SELECT id FROM daemon_schema_migrations WHERE id = ?")
        .get(CANONICAL_PROJECT_IDENTITY_MIGRATION_ID),
    ).toBeNull();
  });

  test("remaps durable references, deduplicates latest deployments, and is marked idempotent", () => {
    const db = database();
    const sshRemote = "git@github.com:ExampleOrg/sample-project.git";
    const httpsAlias = "https://github.com/ExampleOrg/sample-project";
    const schemeLessAlias = "github.com/ExampleOrg/sample-project.git";
    const identity = canonicalRepositoryIdentity(sshRemote);
    const sshProjectId = stableId(`project:${sshRemote}`);
    const httpsAliasId = stableId(`project:${httpsAlias}`);
    const schemeLessAliasId = stableId(`project:${schemeLessAlias}`);
    const canonicalProjectId = stableId(`project:${identity}`);
    const localProjectId = stableId("project:/work/local-only");
    const fileProjectId = stableId("project:file:///work/file-remote.git");

    insertProject(db, {
      id: sshProjectId,
      name: "SSH alias",
      repoUrl: sshRemote,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    insertProject(db, {
      id: httpsAliasId,
      name: "HTTPS alias",
      repoUrl: httpsAlias,
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    insertProject(db, {
      id: canonicalProjectId,
      name: "Canonical project",
      repoUrl: identity,
      createdAt: "2026-01-03T00:00:00.000Z",
    });
    insertProject(db, {
      id: schemeLessAliasId,
      name: "Scheme-less alias",
      repoUrl: schemeLessAlias,
      createdAt: "2026-01-03T01:00:00.000Z",
    });
    insertProject(db, { id: localProjectId, name: "Local", createdAt: "2026-01-04T00:00:00.000Z" });
    insertProject(db, {
      id: fileProjectId,
      name: "File remote",
      repoUrl: "file:///work/file-remote.git",
      createdAt: "2026-01-05T00:00:00.000Z",
    });

    insertDeployment(db, {
      id: stableId(`deployment:${canonicalProjectId}:host-1:context-shared`),
      projectId: canonicalProjectId,
      contextId: "context-shared",
      path: "/work/older-canonical",
      syncedAt: "2026-08-20T10:00:00.000Z",
    });
    insertDeployment(db, {
      id: stableId(`deployment:${sshProjectId}:host-1:context-shared`),
      projectId: sshProjectId,
      contextId: "context-shared",
      path: "/work/newer-ssh",
      syncedAt: "2026-08-21T10:00:00.000Z",
    });
    insertDeployment(db, {
      id: stableId(`deployment:${httpsAliasId}:host-1:context-alias`),
      projectId: httpsAliasId,
      contextId: "context-alias",
      path: "/work/https-alias",
      syncedAt: "2026-08-21T11:00:00.000Z",
    });
    insertDeployment(db, {
      id: stableId(`deployment:${schemeLessAliasId}:host-1:context-alias`),
      projectId: schemeLessAliasId,
      contextId: "context-alias",
      path: "/work/scheme-less-alias",
      syncedAt: "2026-08-21T11:30:00.000Z",
    });
    insertDeployment(db, {
      id: stableId(`deployment:${localProjectId}:host-1:context-local`),
      projectId: localProjectId,
      contextId: "context-local",
      path: "/work/local-only",
      syncedAt: "2026-08-21T12:00:00.000Z",
    });

    db.prepare(
      `
        INSERT INTO context_work_templates (
          id, title, objective, prompt, runtime_adapter, project_id, context_mode,
          live_capabilities_json, created_by, created_at, updated_at
        ) VALUES ('template-1', 'Template', 'Objective', 'Prompt', 'codex', ?,
          'immutable', '[]', 'user', '2026-01-01', '2026-01-01')
      `,
    ).run(sshProjectId);
    const launchRequest = {
      runtimeAdapter: "codex",
      prompt: "Resume queued work",
      projectId: sshProjectId,
    };
    db.prepare(
      `
        INSERT INTO session_launch_operations (
          id, idempotency_key, request_hash, request_json, host_id, repository_key,
          reserved_session_id, phase, message, created_at, updated_at
        ) VALUES ('launch-1', 'launch-key-1', ?, ?, 'host-1', ?, 'reserved-session-1',
          'queued', 'Queued', '2026-01-01', '2026-01-01')
      `,
    ).run(requestHash(launchRequest), JSON.stringify(launchRequest), `host-1:${sshRemote}`);
    db.prepare(
      `
        INSERT INTO workspace_cleanup_operations (
          id, idempotency_key, context_id, host_id, repository_key, path, phase,
          message, created_at, updated_at
        ) VALUES ('cleanup-1', 'cleanup-key-1', 'context-shared', 'host-1', ?,
          '/work/newer-ssh', 'queued', 'Queued', '2026-01-01', '2026-01-01')
      `,
    ).run(`host-1:${sshProjectId}`);
    db.prepare(
      `
        INSERT INTO context_work_runs (
          id, form, status, objective, prompt, runtime_adapter, project_id,
          context_mode, live_capabilities_json, capability_grant_ids_json,
          session_ids_json, route_snapshot_json, output_ids_json, created_by,
          created_at, updated_at
        ) VALUES ('run-1', 'single', 'created', 'Objective', 'Prompt', 'codex', ?,
          'immutable', '[]', '[]', '[]', '[]', '[]', 'user', '2026-01-01', '2026-01-01')
      `,
    ).run(httpsAliasId);

    const snapshot = {
      contextId: "context-shared",
      label: "Historical checkout",
      path: "/work/newer-ssh",
      type: "worktree",
      projectId: sshProjectId,
      projectName: "Historical project name",
      repoRemote: sshRemote,
    };
    db.prepare(
      `
        INSERT INTO sessions (
          id, host_id, context_id, runtime_adapter, status, title, prompt,
          context_snapshot_json, created_at, updated_at
        ) VALUES ('session-1', 'host-1', 'context-shared', 'codex', 'finished',
          'Session', 'Prompt', ?, '2026-01-01', '2026-01-01')
      `,
    ).run(JSON.stringify(snapshot));
    db.prepare(
      `
        INSERT INTO objects (
          id, kind, content_json, metadata_json, status, created_by, created_at, updated_at
        ) VALUES ('object-1', 'note', ?, ?, 'active', 'user', '2026-01-01', '2026-01-01')
      `,
    ).run(
      JSON.stringify({ projectId: sshProjectId, nested: { projectId: sshProjectId } }),
      JSON.stringify({ projectId: httpsAliasId, label: "historical metadata" }),
    );
    db.prepare(
      `
        INSERT INTO credential_backend_profiles (
          id, kind, host_id, state, api_url, project_id, environment, secret_path,
          created_at, updated_at
        ) VALUES ('profile-1', 'infisical', 'host-1', 'active', 'https://infisical.example',
          ?, 'prod', '/app', '2026-01-01', '2026-01-01')
      `,
    ).run(sshProjectId);

    migrateCanonicalProjectIdentities(db);
    const afterFirstRun = {
      projects: db.prepare("SELECT * FROM projects ORDER BY id").all(),
      deployments: db.prepare("SELECT * FROM project_deployments ORDER BY id").all(),
      templates: db.prepare("SELECT id, project_id FROM context_work_templates").all(),
      runs: db.prepare("SELECT id, project_id FROM context_work_runs").all(),
      sessions: db.prepare("SELECT id, context_snapshot_json FROM sessions").all(),
      objects: db.prepare("SELECT id, content_json, metadata_json FROM objects").all(),
      credentials: db.prepare("SELECT id, project_id FROM credential_backend_profiles").all(),
      launches: db
        .prepare(
          "SELECT id, request_hash, request_json, repository_key FROM session_launch_operations",
        )
        .all(),
      cleanups: db.prepare("SELECT id, repository_key FROM workspace_cleanup_operations").all(),
    };
    migrateCanonicalProjectIdentities(db);
    const afterSecondRun = {
      projects: db.prepare("SELECT * FROM projects ORDER BY id").all(),
      deployments: db.prepare("SELECT * FROM project_deployments ORDER BY id").all(),
      templates: db.prepare("SELECT id, project_id FROM context_work_templates").all(),
      runs: db.prepare("SELECT id, project_id FROM context_work_runs").all(),
      sessions: db.prepare("SELECT id, context_snapshot_json FROM sessions").all(),
      objects: db.prepare("SELECT id, content_json, metadata_json FROM objects").all(),
      credentials: db.prepare("SELECT id, project_id FROM credential_backend_profiles").all(),
      launches: db
        .prepare(
          "SELECT id, request_hash, request_json, repository_key FROM session_launch_operations",
        )
        .all(),
      cleanups: db.prepare("SELECT id, repository_key FROM workspace_cleanup_operations").all(),
    };

    expect(afterSecondRun).toEqual(afterFirstRun);
    expect(
      db
        .prepare("SELECT count(*) AS count FROM daemon_schema_migrations WHERE id = ?")
        .get(CANONICAL_PROJECT_IDENTITY_MIGRATION_ID),
    ).toEqual({ count: 1 });
    expect(
      db.prepare("SELECT name, repo_url FROM projects WHERE id = ?").get(canonicalProjectId),
    ).toEqual({
      name: "Canonical project",
      repo_url: identity,
    });
    expect(db.prepare("SELECT count(*) AS count FROM projects").get()).toEqual({ count: 6 });
    expect(
      db
        .prepare(
          "SELECT project_id, path, synced_at FROM project_deployments WHERE context_id = 'context-shared'",
        )
        .get(),
    ).toEqual({
      project_id: canonicalProjectId,
      path: "/work/newer-ssh",
      synced_at: "2026-08-21T10:00:00.000Z",
    });
    expect(
      db
        .prepare(
          "SELECT project_id, path, synced_at FROM project_deployments WHERE context_id = 'context-alias'",
        )
        .get(),
    ).toEqual({
      project_id: canonicalProjectId,
      path: "/work/scheme-less-alias",
      synced_at: "2026-08-21T11:30:00.000Z",
    });
    expect(db.prepare("SELECT count(*) AS count FROM project_deployments").get()).toEqual({
      count: 3,
    });
    expect(
      db.prepare("SELECT project_id FROM context_work_templates WHERE id = 'template-1'").get(),
    ).toEqual({
      project_id: canonicalProjectId,
    });
    expect(db.prepare("SELECT project_id FROM context_work_runs WHERE id = 'run-1'").get()).toEqual(
      {
        project_id: canonicalProjectId,
      },
    );
    expect(
      JSON.parse(
        String(
          (
            db
              .prepare("SELECT context_snapshot_json FROM sessions WHERE id = 'session-1'")
              .get() as {
              context_snapshot_json: string;
            }
          ).context_snapshot_json,
        ),
      ),
    ).toEqual({ ...snapshot, projectId: canonicalProjectId });
    const object = db
      .prepare("SELECT content_json, metadata_json FROM objects WHERE id = 'object-1'")
      .get() as { content_json: string; metadata_json: string };
    expect(JSON.parse(object.content_json)).toEqual({
      projectId: canonicalProjectId,
      nested: { projectId: sshProjectId },
    });
    expect(JSON.parse(object.metadata_json)).toEqual({
      projectId: canonicalProjectId,
      label: "historical metadata",
    });
    expect(
      db.prepare("SELECT project_id FROM credential_backend_profiles WHERE id = 'profile-1'").get(),
    ).toEqual({
      project_id: sshProjectId,
    });
    expect(db.prepare("SELECT repo_url FROM projects WHERE id = ?").get(fileProjectId)).toEqual({
      repo_url: "file:///work/file-remote.git",
    });
    expect(db.prepare("SELECT repo_url FROM projects WHERE id = ?").get(localProjectId)).toEqual({
      repo_url: null,
    });
    const migratedLaunch = db
      .prepare(
        "SELECT request_hash, request_json, repository_key FROM session_launch_operations WHERE id = 'launch-1'",
      )
      .get() as { request_hash: string; request_json: string; repository_key: string };
    const canonicalLaunchRequest = { ...launchRequest, projectId: canonicalProjectId };
    expect(JSON.parse(migratedLaunch.request_json)).toEqual(canonicalLaunchRequest);
    expect(migratedLaunch.request_hash).toBe(requestHash(canonicalLaunchRequest));
    expect(migratedLaunch.repository_key).toBe(`host-1:${identity}`);
    expect(
      db
        .prepare("SELECT repository_key FROM workspace_cleanup_operations WHERE id = 'cleanup-1'")
        .get(),
    ).toEqual({ repository_key: `host-1:${canonicalProjectId}` });
  });
});
