import type { SchemaDatabase } from "./migrations";

export function migrateDeployment(db: Pick<SchemaDatabase, "exec">) {
  db.exec(`
      CREATE TABLE IF NOT EXISTS deployment_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS deployment_members (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS deployment_devices (host_id TEXT PRIMARY KEY, member_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS deployment_invitations (digest TEXT PRIMARY KEY, member_id TEXT NOT NULL, expires_at INTEGER NOT NULL, consumed INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS deployment_resources (kind TEXT NOT NULL, id TEXT NOT NULL, owner_member_id TEXT NOT NULL, grants_json TEXT NOT NULL DEFAULT '[]', account_connection_id TEXT, PRIMARY KEY(kind,id));
      CREATE TABLE IF NOT EXISTS chatgpt_connections (id TEXT PRIMARY KEY, owner_member_id TEXT NOT NULL, metadata_json TEXT NOT NULL, credential_ref TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS chatgpt_refresh_leases (id TEXT PRIMARY KEY, holder TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS deployment_jobs (id TEXT PRIMARY KEY, host_id TEXT NOT NULL, owner_member_id TEXT NOT NULL, connection_id TEXT, session_id TEXT);
      CREATE TABLE IF NOT EXISTS deployment_drafts (id TEXT PRIMARY KEY, member_id TEXT NOT NULL, host_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS deployment_browser_access (member_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE IF NOT EXISTS deployment_browser_identities (issuer TEXT NOT NULL, subject TEXT NOT NULL, member_id TEXT NOT NULL UNIQUE, PRIMARY KEY(issuer, subject));
      CREATE TABLE IF NOT EXISTS deployment_browser_invitations (digest TEXT PRIMARY KEY, member_id TEXT NOT NULL, email TEXT NOT NULL, expires_at INTEGER NOT NULL, consumed INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS deployment_browser_sessions (digest TEXT PRIMARY KEY, member_id TEXT NOT NULL, csrf TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS deployment_browser_attempts (digest TEXT PRIMARY KEY, browser_digest TEXT NOT NULL, value TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS deployment_execution_profiles (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS deployment_execution_bindings (job_id TEXT PRIMARY KEY, value TEXT NOT NULL, session_id TEXT UNIQUE);
    `);
}
