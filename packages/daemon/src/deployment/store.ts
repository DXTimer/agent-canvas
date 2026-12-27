import { migrateDeployment } from "../db/deployment-migration";
import { createHash, randomUUID } from "node:crypto";
import type {
  DeploymentConfiguration,
  DeploymentMember,
  DeploymentSnapshot,
  ResourceKind,
  ResourceSharing,
  ResourceAccess,
  SharingGrant,
} from "@agent-canvas/shared";
import { httpError } from "../http";

export type DeploymentDatabase = {
  exec(sql: string): unknown;
  prepare(sql: string): {
    get(...values: unknown[]): unknown;
    all(...values: unknown[]): unknown[];
    run(...values: unknown[]): unknown;
  };
};
export const invitationDigest = (value: string) => createHash("sha256").update(value).digest("hex");

/** Metadata only. OAuth tokens and pairing invitation plaintext never enter this database. */
export class DeploymentStore {
  constructor(
    readonly db: DeploymentDatabase,
    readonly hostId: string,
  ) {
    migrateDeployment(db);
  }
  chatGptHostId(): string {
    const key = `chatgpt-host-id:${this.hostId}`;
    this.db
      .prepare("INSERT OR IGNORE INTO deployment_state VALUES (?, ?)")
      .run(key, `urn:uuid:${randomUUID()}`);
    return (
      this.db.prepare("SELECT value FROM deployment_state WHERE key = ?").get(key) as {
        value: string;
      }
    ).value;
  }
  configuration(): DeploymentConfiguration | null {
    const row = this.db
      .prepare("SELECT value FROM deployment_state WHERE key = 'configuration'")
      .get() as { value: string } | undefined;
    return row ? JSON.parse(row.value) : null;
  }
  saveConfiguration(value: DeploymentConfiguration) {
    this.db
      .prepare("INSERT OR REPLACE INTO deployment_state VALUES ('configuration', ?)")
      .run(JSON.stringify(value));
  }
  initialize(name: string, memberName: string, address: string) {
    if (this.configuration())
      throw httpError(409, "This installation already belongs to a deployment.");
    const deploymentName = label(name);
    const member: DeploymentMember = {
      id: randomUUID(),
      name: label(memberName),
      administrator: true,
    };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.putMember(member);
      this.bindDevice(this.hostId, member.id);
      this.saveConfiguration({
        id: randomUUID(),
        name: deploymentName,
        controllerHostId: this.hostId,
        controllerAddress: address,
        localMemberId: member.id,
      });
      this.claim("host", this.hostId, member.id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.snapshot(member.id);
  }
  putMember(member: DeploymentMember) {
    this.db
      .prepare("INSERT OR REPLACE INTO deployment_members VALUES (?, ?)")
      .run(member.id, JSON.stringify(member));
  }
  member(id: string): DeploymentMember {
    const row = this.db.prepare("SELECT value FROM deployment_members WHERE id = ?").get(id) as
      | { value: string }
      | undefined;
    if (!row) throw httpError(403, "Deployment membership is unavailable.");
    return JSON.parse(row.value);
  }
  members(): DeploymentMember[] {
    return this.db
      .prepare("SELECT value FROM deployment_members ORDER BY id")
      .all()
      .map((row) => JSON.parse((row as { value: string }).value));
  }
  bindDevice(hostId: string, memberId: string) {
    this.member(memberId);
    const existing = this.memberForDevice(hostId);
    if (existing && existing !== memberId)
      throw httpError(409, "This device already belongs to another member.");
    this.db
      .prepare("INSERT OR REPLACE INTO deployment_devices VALUES (?, ?)")
      .run(hostId, memberId);
  }
  memberForDevice(hostId: string): string | undefined {
    return (
      this.db.prepare("SELECT member_id FROM deployment_devices WHERE host_id = ?").get(hostId) as
        | { member_id: string }
        | undefined
    )?.member_id;
  }
  snapshot(memberId = this.configuration()?.localMemberId): DeploymentSnapshot {
    const configuration = this.configuration();
    return {
      configuration: configuration
        ? { ...configuration, localMemberId: memberId ?? configuration.localMemberId }
        : null,
      member: memberId ? this.member(memberId) : null,
      members: configuration ? this.members() : [],
    };
  }
  invite(
    actorId: string,
    token: string,
    expiresAt: string,
    input: { name?: string; memberId?: string },
  ) {
    if (!Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.now())
      throw httpError(400, "An invitation must have a future expiry.");
    const actor = this.member(actorId);
    if (input.memberId && input.memberId !== actorId)
      throw httpError(403, "Only a member can link another device to their own identity.");
    if (!actor.administrator && input.memberId !== actorId)
      throw httpError(403, "Only deployment administrators can invite new members.");
    const member = input.memberId
      ? this.member(input.memberId)
      : { id: randomUUID(), name: label(input.name ?? "Team member"), administrator: false };
    this.putMember(member);
    this.db
      .prepare("INSERT INTO deployment_invitations VALUES (?, ?, ?, 0)")
      .run(invitationDigest(token), member.id, Date.parse(expiresAt));
    return member;
  }
  accept(token: string, hostId: string) {
    const digest = invitationDigest(token);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare(
          "SELECT member_id, expires_at, consumed FROM deployment_invitations WHERE digest = ?",
        )
        .get(digest) as { member_id: string; expires_at: number; consumed: number } | undefined;
      if (!row || row.consumed || row.expires_at <= Date.now())
        throw httpError(403, "The deployment invitation expired or was already used.");
      this.bindDevice(hostId, row.member_id);
      this.claim("host", hostId, row.member_id);
      this.db
        .prepare("UPDATE deployment_invitations SET consumed = 1 WHERE digest = ?")
        .run(digest);
      this.db.exec("COMMIT");
      return this.snapshot(row.member_id);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  claim(kind: ResourceKind, id: string, owner: string) {
    this.member(owner);
    const current = this.resource(kind, id);
    if (current && current.ownerMemberId !== owner)
      throw httpError(403, "Resource ownership cannot be replaced.");
    this.db
      .prepare(
        "INSERT OR IGNORE INTO deployment_resources (kind, id, owner_member_id) VALUES (?, ?, ?)",
      )
      .run(kind, id, owner);
  }
  resource(kind: ResourceKind, id: string): ResourceSharing | undefined {
    const row = this.db
      .prepare(
        "SELECT owner_member_id, grants_json FROM deployment_resources WHERE kind = ? AND id = ?",
      )
      .get(kind, id) as { owner_member_id: string; grants_json: string } | undefined;
    return row
      ? {
          kind,
          resourceId: id,
          ownerMemberId: row.owner_member_id,
          grants: JSON.parse(row.grants_json),
        }
      : undefined;
  }
  access(kind: ResourceKind, id: string, actor: string): ResourceAccess {
    this.member(actor);
    const resource = this.resource(kind, id);
    if (!resource) return "none";
    if (resource.ownerMemberId === actor) return "owner";
    const grants = resource.grants.filter(
      (grant) => grant.memberId === actor || grant.memberId === "deployment",
    );
    if (grants.some((grant) => grant.access === "full")) return "full";
    if (grants.some((grant) => grant.access === "use")) return "use";
    return grants.length ? "read" : "none";
  }
  assert(
    kind: ResourceKind,
    id: string,
    actor: string,
    required: "read" | "full" | "use" | "owner",
  ) {
    const access = this.access(kind, id, actor);
    const allowed =
      access === "owner" || (required === "read" && access !== "none") || access === required;
    if (!allowed)
      throw httpError(403, "This resource has not been shared with you for that action.");
  }
  share(kind: ResourceKind, id: string, actor: string, grants: SharingGrant[]) {
    this.assert(kind, id, actor, "owner");
    if (!Array.isArray(grants) || grants.length > 100)
      throw httpError(400, "Invalid sharing recipients.");
    const seen = new Set<string>();
    for (const grant of grants) {
      if (grant.memberId !== "deployment") this.member(grant.memberId);
      if (
        seen.has(grant.memberId) ||
        !(kind === "host" ? grant.access === "use" : ["read", "full"].includes(grant.access))
      )
        throw httpError(400, "Invalid sharing permission.");
      seen.add(grant.memberId);
    }
    this.db
      .prepare("UPDATE deployment_resources SET grants_json = ? WHERE kind = ? AND id = ?")
      .run(JSON.stringify(grants), kind, id);
    return this.resource(kind, id)!;
  }
  attachAccount(sessionId: string, accountId: string) {
    this.db
      .prepare(
        "UPDATE deployment_resources SET account_connection_id = ? WHERE kind = 'session' AND id = ?",
      )
      .run(accountId, sessionId);
  }
  accountForSession(sessionId: string): string | undefined {
    return (
      (
        this.db
          .prepare(
            "SELECT account_connection_id FROM deployment_resources WHERE kind = 'session' AND id = ?",
          )
          .get(sessionId) as { account_connection_id: string | null } | undefined
      )?.account_connection_id ?? undefined
    );
  }
  createJob(id: string, hostId: string, owner: string, connectionId?: string) {
    this.assert("host", hostId, owner, "use");
    this.db
      .prepare("INSERT INTO deployment_jobs VALUES (?, ?, ?, ?, NULL)")
      .run(id, hostId, owner, connectionId ?? null);
  }
  bindJob(id: string, hostId: string, sessionId: string) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const job = this.db.prepare("SELECT * FROM deployment_jobs WHERE id = ?").get(id) as
        | {
            host_id: string;
            owner_member_id: string;
            connection_id: string | null;
            session_id: string | null;
          }
        | undefined;
      if (!job || job.host_id !== hostId || (job.session_id && job.session_id !== sessionId))
        throw httpError(403, "This worker has no authorization for that launch.");
      this.claim("session", sessionId, job.owner_member_id);
      if (job.connection_id) this.attachAccount(sessionId, job.connection_id);
      this.db.prepare("UPDATE deployment_jobs SET session_id = ? WHERE id = ?").run(sessionId, id);
      this.db
        .prepare("UPDATE deployment_execution_bindings SET session_id = ? WHERE job_id = ?")
        .run(sessionId, id);
      this.db.exec("COMMIT");
      return this.resource("session", sessionId)!;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  hostForSession(id: string): string | undefined {
    return (
      this.db.prepare("SELECT host_id FROM deployment_jobs WHERE session_id = ?").get(id) as
        | { host_id: string }
        | undefined
    )?.host_id;
  }
  visibleSessionIds(memberId: string): string[] {
    return this.db
      .prepare("SELECT id FROM deployment_resources WHERE kind = 'session'")
      .all()
      .map((row) => (row as { id: string }).id)
      .filter((id) => this.access("session", id, memberId) !== "none");
  }
}
function label(value: string) {
  if (typeof value !== "string") throw httpError(400, "A name is required.");
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 160)
    throw httpError(400, "A name between 1 and 160 characters is required.");
  return trimmed;
}
