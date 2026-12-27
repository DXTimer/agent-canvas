import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SecretReference } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { InfisicalHostRuntime } from "../secrets/infisical-host-runtime";
import {
  createCredentialBackendProfiles,
  credentialBackendSetupPayloadDigest,
  credentialBackendRevokePayloadDigest,
} from "./credential-backend-profiles";

const roots: string[] = [];
const databases: Database[] = [];
afterEach(async () => {
  databases.splice(0).forEach((db) => db.close());
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true })));
});

// Unit/contract coverage only; scripts/verify-infisical-runtime.ts is the real-provider gate.
class TestRuntime extends InfisicalHostRuntime {
  values = new Map<string, string>();
  deny = false;
  override async accessToken() {
    return "synthetic-token";
  }
  override async write(ref: SecretReference, value: string) {
    if (this.deny) throw new Error("synthetic denial");
    this.values.set(JSON.stringify(ref), value);
  }
  override async read(ref: SecretReference) {
    const value = this.values.get(JSON.stringify(ref));
    if (value === undefined) throw new Error("missing");
    return value;
  }
  override async delete(ref: SecretReference) {
    this.values.delete(JSON.stringify(ref));
  }
}
const proposal = {
  profileId: "default",
  kind: "infisical" as const,
  hostId: "host-1",
  apiUrl: "https://app.infisical.com",
  projectId: "platform-project",
  environment: "dev",
  secretPath: "/",
  requestSurface: "control_form" as const,
};
const fields = { clientId: "unit-client", clientSecret: "unit-bootstrap-secret" };
async function harness() {
  const directory = await mkdtemp(join(tmpdir(), "ac-infisical-setup-test-"));
  roots.push(directory);
  const db = new Database(":memory:");
  databases.push(db);
  initializeDaemonDatabase(db);
  const runtime = new TestRuntime(directory);
  const audit: unknown[] = [];
  const profiles = createCredentialBackendProfiles({
    db,
    hostId: "host-1",
    runtime,
    now: () => "2026-09-20T00:00:00.000Z",
    assertLocalWritable: () => undefined,
    recordAudit: (event) => audit.push(event),
  });
  const review = profiles.propose(proposal);
  const payloadSalt = "a".repeat(64);
  const input = {
    fields,
    challengeId: "challenge",
    presenceResponse: {},
    actionDigest: "digest",
    payloadSalt,
    payloadDigest: credentialBackendSetupPayloadDigest(
      payloadSalt,
      review.request.id,
      review.profile,
      fields,
    ),
  };
  const approve = () =>
    profiles.setApprovalVerifier(async () => ({
      action: "configure_credential_backend",
      credentialId: "human-1",
      targetHostId: "host-1",
    }));
  return { directory, db, runtime, profiles, review, input, approve, audit };
}
test("proposes redacted, idempotent setup and requires exact human approval", async () => {
  const state = await harness();
  expect(state.profiles.propose(proposal)).toEqual(state.review);
  expect(JSON.stringify(state.review)).not.toContain(fields.clientSecret);
  await expect(
    state.profiles.fulfill("http://localhost:5173", state.review.request.id, state.input),
  ).rejects.toThrow("human approval");
  state.approve();
  await expect(
    state.profiles.fulfill("http://localhost:5173", state.review.request.id, {
      ...state.input,
      payloadDigest: "wrong",
    }),
  ).rejects.toThrow("payload changed");
  expect(() =>
    state.profiles.propose({ ...proposal, clientSecret: fields.clientSecret } as never),
  ).toThrow("unsupported fields");
});
test("stores bootstrap only in protected external files; SQLite and audit contain metadata only", async () => {
  const state = await harness();
  state.approve();
  const result = await state.profiles.fulfill(
    "http://localhost:5173",
    state.review.request.id,
    state.input,
  );
  expect(result.profile.state).toBe("active");
  expect(result.request.state).toBe("fulfilled");
  expect((await stat(state.directory)).mode & 0o777).toBe(0o700);
  expect((await stat(join(state.directory, "default.identity.json"))).mode & 0o777).toBe(0o600);
  expect(state.runtime.values.size).toBe(0);
  expect(
    JSON.stringify(state.db.prepare("SELECT * FROM credential_backend_profiles").all()),
  ).not.toContain(fields.clientSecret);
  expect(JSON.stringify(state.audit)).not.toContain(fields.clientSecret);
  expect(
    state.db
      .prepare("SELECT bootstrap_secret_ref, cleanup_secret_ref FROM credential_backend_profiles")
      .get(),
  ).toEqual({ bootstrap_secret_ref: null, cleanup_secret_ref: null });
});
test("provider verification failure does not activate the connection", async () => {
  const state = await harness();
  state.approve();
  state.runtime.deny = true;
  await expect(
    state.profiles.fulfill("http://localhost:5173", state.review.request.id, state.input),
  ).rejects.toThrow("verification failed");
  expect(state.profiles.getProfile("default").state).toBe("invalid");
});
test("restores standalone configuration without accessing Keychain or authenticating", async () => {
  const state = await harness();
  await state.runtime.configure("default", {
    siteUrl: proposal.apiUrl,
    ...fields,
    platformProjectId: proposal.projectId,
  });
  await state.profiles.restoreActiveProfiles();
  expect(state.profiles.getProfile("default")).toMatchObject({
    state: "active",
    projectId: proposal.projectId,
  });
});
test("disconnect requires reviewed human approval and removes local bootstrap", async () => {
  const state = await harness();
  state.approve();
  await state.profiles.fulfill("http://localhost:5173", state.review.request.id, state.input);
  const profile = state.profiles.getProfile("default");
  state.profiles.setRevocationApprovalVerifier(async () => ({
    action: "revoke_credential_backend",
    credentialId: "human-1",
    targetHostId: "host-1",
  }));
  const input = {
    challengeId: "challenge",
    presenceResponse: {},
    actionDigest: "digest",
    payloadSalt: "b".repeat(64),
    payloadDigest: credentialBackendRevokePayloadDigest("b".repeat(64), profile),
  };
  expect((await state.profiles.revoke("http://localhost:5173", "default", input)).state).toBe(
    "revoked",
  );
  expect((await state.runtime.status()).configured).toBe(false);
});
