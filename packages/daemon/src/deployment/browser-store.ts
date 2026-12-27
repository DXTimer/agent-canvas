import { randomBytes, randomUUID } from "node:crypto";
import type { DeploymentMember } from "@agent-canvas/shared";
import { httpError } from "../http";
import { DeploymentStore, invitationDigest as digest } from "./store";

export const browserRandom = () => randomBytes(32).toString("base64url");
export const BROWSER_SESSION_TTL = 8 * 60 * 60_000;
export type BrowserSession = {
  digest: string;
  member_id: string;
  csrf: string;
  expires_at: number;
};
export type GoogleIdentity = { issuer: string; subject: string; email: string; verified: boolean };
export type BrowserAuthorizationAttempt = { verifier: string; nonce: string; invitation?: string };

export class BrowserStore {
  private listeners = new Set<(memberId?: string, sessionId?: string) => void>();
  watch(listener: (memberId?: string, sessionId?: string) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  constructor(
    readonly deployment: DeploymentStore,
    readonly now = () => Date.now(),
  ) {}
  get db() {
    return this.deployment.db;
  }
  invite(actor: string, email: string, name?: string, self = false, memberId?: string) {
    const owner = this.deployment.member(actor);
    if (!owner.administrator)
      throw httpError(403, "Only administrators can invite browser members.");
    const normalized = email?.trim().toLowerCase();
    if (!normalized || normalized.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized))
      throw httpError(400, "A valid Google account email is required.");
    if (self && memberId)
      throw httpError(400, "Choose self enrollment or an existing member, not both.");
    const member: DeploymentMember = memberId
      ? this.deployment.member(memberId)
      : self
        ? owner
        : {
            id: randomUUID(),
            name: name?.trim().slice(0, 160) || normalized,
            administrator: false,
          };
    if (member.administrator && member.id !== actor)
      throw httpError(
        403,
        "Administrators bootstrap their own browser identity through the private CLI.",
      );
    const invitation = browserRandom(),
      expiresAt = this.now() + 24 * 60 * 60_000;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.deployment.putMember(member);
      this.db
        .prepare("INSERT INTO deployment_browser_invitations VALUES (?, ?, ?, ?, 0)")
        .run(digest(invitation), member.id, normalized, expiresAt);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return { invitation, member, expiresAt: new Date(expiresAt).toISOString() };
  }
  enabled(memberId: string) {
    return (
      (
        this.db
          .prepare("SELECT enabled FROM deployment_browser_access WHERE member_id = ?")
          .get(memberId) as { enabled: number } | undefined
      )?.enabled === 1
    );
  }
  enroll(identity: GoogleIdentity, invitation?: string) {
    if (
      !identity.verified ||
      !identity.subject ||
      identity.issuer !== "https://accounts.google.com"
    )
      throw httpError(403, "A verified Google identity is required.");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const bound = this.db
        .prepare(
          "SELECT member_id FROM deployment_browser_identities WHERE issuer = ? AND subject = ?",
        )
        .get(identity.issuer, identity.subject) as { member_id: string } | undefined;
      let memberId = bound?.member_id;
      if (invitation) {
        const row = this.db
          .prepare("SELECT * FROM deployment_browser_invitations WHERE digest = ?")
          .get(digest(invitation)) as
          | { member_id: string; email: string; expires_at: number; consumed: number }
          | undefined;
        if (
          !row ||
          row.consumed ||
          row.expires_at <= this.now() ||
          row.email !== identity.email.toLowerCase()
        )
          throw httpError(
            403,
            "This invitation is expired, used, or intended for another Google account.",
          );
        if (memberId && memberId !== row.member_id)
          throw httpError(403, "This Google account already belongs to another member.");
        const other = this.db
          .prepare("SELECT subject FROM deployment_browser_identities WHERE member_id = ?")
          .get(row.member_id) as { subject: string } | undefined;
        if (other && other.subject !== identity.subject)
          throw httpError(403, "This member is already linked to another Google account.");
        memberId = row.member_id;
        this.db
          .prepare("INSERT OR IGNORE INTO deployment_browser_identities VALUES (?, ?, ?)")
          .run(identity.issuer, identity.subject, memberId);
        this.db
          .prepare("INSERT OR REPLACE INTO deployment_browser_access VALUES (?, 1)")
          .run(memberId);
        this.db
          .prepare("UPDATE deployment_browser_invitations SET consumed = 1 WHERE digest = ?")
          .run(digest(invitation));
      }
      if (!memberId || !this.enabled(memberId))
        throw httpError(403, "Your account has no browser access to this deployment.");
      this.deployment.member(memberId);
      this.db.exec("COMMIT");
      return memberId;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  createSession(memberId: string) {
    if (!this.enabled(memberId)) throw httpError(403, "Browser access has been revoked.");
    this.db
      .prepare("DELETE FROM deployment_browser_sessions WHERE expires_at <= ?")
      .run(this.now());
    const token = browserRandom();
    const session: BrowserSession = {
      digest: digest(token),
      member_id: memberId,
      csrf: browserRandom(),
      expires_at: this.now() + BROWSER_SESSION_TTL,
    };
    this.db
      .prepare("INSERT INTO deployment_browser_sessions VALUES (?, ?, ?, ?)")
      .run(session.digest, memberId, session.csrf, session.expires_at);
    return { token, session };
  }
  session(token?: string): BrowserSession | undefined {
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return;
    const row = this.db
      .prepare("SELECT * FROM deployment_browser_sessions WHERE digest = ?")
      .get(digest(token)) as BrowserSession | undefined;
    return row && row.expires_at > this.now() && this.enabled(row.member_id) ? row : undefined;
  }
  endSession(id: string) {
    this.db.prepare("DELETE FROM deployment_browser_sessions WHERE digest = ?").run(id);
    for (const listener of this.listeners) listener(undefined, id);
  }
  revoke(actor: string, memberId: string) {
    if (!this.deployment.member(actor).administrator)
      throw httpError(403, "Only administrators can revoke browser access.");
    this.deployment.member(memberId);
    this.db.prepare("INSERT OR REPLACE INTO deployment_browser_access VALUES (?, 0)").run(memberId);
    this.db.prepare("DELETE FROM deployment_browser_sessions WHERE member_id = ?").run(memberId);
    this.db
      .prepare("UPDATE deployment_browser_invitations SET consumed = 1 WHERE member_id = ?")
      .run(memberId);
    for (const listener of this.listeners) listener(memberId);
  }
  attempt(browserToken: string, value: BrowserAuthorizationAttempt) {
    this.db
      .prepare("DELETE FROM deployment_browser_attempts WHERE expires_at <= ?")
      .run(this.now());
    const count = this.db
      .prepare("SELECT COUNT(*) AS count FROM deployment_browser_attempts")
      .get() as { count: number };
    if (count.count >= 100) throw httpError(429, "Too many pending sign-in attempts.");
    const state = browserRandom();
    this.db
      .prepare("INSERT INTO deployment_browser_attempts VALUES (?, ?, ?, ?)")
      .run(digest(state), digest(browserToken), JSON.stringify(value), this.now() + 10 * 60_000);
    return state;
  }
  consumeAttempt(state: string, browserToken: string) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare("SELECT * FROM deployment_browser_attempts WHERE digest = ?")
        .get(digest(state)) as
        | { browser_digest: string; value: string; expires_at: number }
        | undefined;
      if (!row || row.expires_at <= this.now() || row.browser_digest !== digest(browserToken))
        throw httpError(403, "This sign-in attempt expired or belongs to another browser.");
      this.db
        .prepare("DELETE FROM deployment_browser_attempts WHERE digest = ?")
        .run(digest(state));
      this.db.exec("COMMIT");
      return JSON.parse(row.value) as BrowserAuthorizationAttempt;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
