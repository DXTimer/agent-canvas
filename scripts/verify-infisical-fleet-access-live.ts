/** Real Infisical + actual signed loopback HTTP. No existing fleet host is changed.
 * Interactive WebAuthn is a unit-tested approval test double here, not live UI acceptance.
 */
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { HostRecord, SecretAccessOperation } from "../packages/shared/src";
import {
  createSecretAccessActions,
  secretAccessPayloadDigest,
} from "../packages/daemon/src/secrets/secret-access-actions";
import { createFleetSecretEndpoint } from "../packages/daemon/src/secrets/fleet-secret-endpoint";
import { handleSecretAccessHttpRoute } from "../packages/daemon/src/secrets/secret-access-http-routes";
import {
  InfisicalError,
  InfisicalHostRuntime,
} from "../packages/daemon/src/secrets/infisical-host-runtime";
import { InfisicalManagement } from "../packages/daemon/src/secrets/infisical-management";
import { readPrivateJson, writePrivateJson } from "../packages/daemon/src/secrets/private-state";
import { signPayload } from "../packages/daemon/src/auth/signing";
import { signedRequestHeaders } from "../packages/daemon/src/auth/signed-requests";
import { verifySignedRequestIfRequired } from "../packages/daemon/src/auth/signed-mutations";
import { forgetRequestBody, sendJson } from "../packages/daemon/src/http";

if (!process.argv.includes("--live")) throw new Error("Explicit --live required.");
const original = new InfisicalHostRuntime();
const directory = await mkdtemp(join(tmpdir(), "ac-fleet-access-live-"));
const setup = new InfisicalHostRuntime(join(directory, "setup"), original.cli);
const receiver = new InfisicalHostRuntime(join(directory, "receiver"), original.cli);
const sharedReceiver = new InfisicalHostRuntime(join(directory, "shared-receiver"), original.cli);
const admin = new InfisicalManagement(setup);
const setupKeys = generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
const receiverKeys = generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
const setupId = `setup-${randomUUID()}`;
const receiverId = `receiver-${randomUUID()}`;
const sharedReceiverId = `shared-receiver-${randomUUID()}`;
const sharedEndpoint = createFleetSecretEndpoint({
  hostId: sharedReceiverId,
  runtime: sharedReceiver,
  signReceipt: (value) => signPayload(receiverKeys.privateKey, value),
  assertLocalWritable: () => undefined,
});
const endpoint = createFleetSecretEndpoint({
  hostId: receiverId,
  runtime: receiver,
  signReceipt: (value) => signPayload(receiverKeys.privateKey, value),
  assertLocalWritable: () => undefined,
});
const receiverActions = createSecretAccessActions({
  hostId: receiverId,
  runtime: receiver,
  hosts: () => [],
  assertLocalWritable: () => undefined,
  assertHostWritable: () => undefined,
  localEndpoint: endpoint,
  fetchSignedJson: async () => {
    throw new Error("Local reference discovery must not contact a peer.");
  },
});
let readOnlyPeer = false;
const trust = (id: string) =>
  id === setupId ? { publicKey: setupKeys.publicKey, readOnly: readOnlyPeer } : undefined;
const server = createServer(async (request, response) => {
  const url = new URL(request.url!, "http://127.0.0.1");
  try {
    await verifySignedRequestIfRequired(request, url, trust);
    const handled = await handleSecretAccessHttpRoute({
      request,
      response,
      url,
      endpoint: (caller, request) =>
        request.hostId === sharedReceiverId
          ? sharedEndpoint(caller, request)
          : endpoint(caller, request),
      getTrustRecord: trust,
      actions: receiverActions,
    });
    if (!handled) sendJson(response, {}, 404);
  } catch (error) {
    sendJson(
      response,
      { error: "Acceptance request refused; details withheld." },
      (error as { status?: number }).status ?? 400,
    );
  } finally {
    forgetRequestBody(request);
  }
});
await new Promise<void>((yes, no) => {
  server.once("error", no);
  server.listen(0, "127.0.0.1", yes);
});
const address = server.address();
assert(address && typeof address !== "string");
const origin = `http://127.0.0.1:${address.port}`;
const host: HostRecord = {
  id: receiverId,
  name: "Disposable Infisical recipient",
  address: origin,
  capabilities: [],
  daemonVersion: "acceptance",
  status: "online",
  lastSeen: new Date().toISOString(),
  pairing: {
    state: "paired",
    pairedAt: new Date().toISOString(),
    publicKey: receiverKeys.publicKey,
    address: origin,
    lastSeen: new Date().toISOString(),
  },
};
const actions = createSecretAccessActions({
  hostId: setupId,
  runtime: setup,
  hosts: () => [
    host,
    { ...host, id: sharedReceiverId, name: "Disposable shared identity recipient" },
  ],
  assertLocalWritable: () => undefined,
  assertHostWritable: () => undefined,
  localEndpoint: endpoint,
  fetchSignedJson: async <T>(
    _host: HostRecord,
    url: string,
    _timeout?: number,
    init: RequestInit = {},
  ): Promise<T> => {
    const response = await fetch(url, {
      ...init,
      headers: signedRequestHeaders({
        targetUrl: url,
        init,
        hostId: setupId,
        privateKey: setupKeys.privateKey,
        timestamp: new Date().toISOString(),
        nonce: randomUUID(),
      }),
      signal: AbortSignal.timeout(45_000),
    });
    assert(response.ok, `Signed host request failed: HTTP ${response.status}`);
    return (await response.json()) as T;
  },
});
actions.setApprovalVerifier(async (_origin, review) => ({
  action: "manage_secret_access",
  targetHostId: review.operation.hostId,
  authorizationRequestId: review.id,
  credentialId: "approval-test-double",
}));
async function approved(operation: SecretAccessOperation) {
  const review = await actions.propose(operation);
  const payloadSalt = "b".repeat(64);
  return actions.approve("http://localhost:5173", review.id, {
    challengeId: "test-double",
    presenceResponse: {},
    actionDigest: "a".repeat(64),
    payloadSalt,
    payloadDigest: secretAccessPayloadDigest(payloadSalt, review),
  });
}
const projects: string[] = [];
const report = (check: string, extra = {}) =>
  console.log(JSON.stringify({ check, passed: true, ...extra }));
async function providerDenied(work: () => Promise<unknown>) {
  await assert.rejects(
    work,
    (error) => error instanceof InfisicalError && [401, 403, 404].includes(error.status),
  );
}
async function waitForGrant(work: () => Promise<void>) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      await work();
      return;
    } catch (error) {
      if (
        !(error instanceof InfisicalError) ||
        ![401, 403, 404].includes(error.status) ||
        Date.now() >= deadline
      )
        throw error;
    }
    await Bun.sleep(2000);
  }
}
try {
  await setup.configure("default", await original.connection("default", true), true);
  const dev = await admin.createProject(
    "Agent Canvas fleet acceptance dev",
    `ac-fleet-dev-${Date.now()}`,
  );
  projects.push(dev.id);
  const prod = await admin.createProject(
    "Agent Canvas fleet acceptance prod",
    `ac-fleet-prod-${Date.now()}`,
  );
  projects.push(prod.id);
  await writePrivateJson(join(setup.directory, "default.catalog.json"), {
    organizationId: await admin.organizationId(),
    siteUrl: "https://app.infisical.com",
    authorizationBoundary: "project",
    projects: [
      { ...dev, purpose: "development" },
      { ...prod, purpose: "production" },
    ],
  });
  const ref = {
    connection: "default",
    projectId: dev.id,
    environment: "dev",
    path: "/",
    key: "AC_FLEET_SELECTED",
  };
  const value = randomUUID();
  await setup.write(ref, value, true);
  await setup.write({ ...ref, projectId: prod.id }, randomUUID(), true);
  // Real request authentication and read-only enforcement, before any identity.
  const url = `${origin}/api/secrets/access/internal`;
  const statusBody = JSON.stringify({
    kind: "status",
    connection: "default",
    hostId: receiverId,
    nonce: randomUUID(),
  });
  assert.equal((await fetch(url, { method: "POST", body: statusBody })).status, 403);
  const init = { method: "POST", body: statusBody };
  const signed = signedRequestHeaders({
    targetUrl: url,
    init,
    hostId: setupId,
    privateKey: setupKeys.privateKey,
    timestamp: new Date().toISOString(),
    nonce: randomUUID(),
  });
  assert.equal((await fetch(url, { ...init, headers: signed })).status, 200);
  assert.equal((await fetch(url, { ...init, headers: signed })).status, 401);
  report("actual-http-signature-and-replay-boundary");
  readOnlyPeer = true;
  const mutation = {
    method: "POST",
    body: JSON.stringify({
      kind: "revoke",
      hostId: receiverId,
      connection: "default",
      projectId: dev.id,
      nonce: randomUUID(),
    }),
  };
  assert.equal(
    (
      await fetch(url, {
        ...mutation,
        headers: signedRequestHeaders({
          targetUrl: url,
          init: mutation,
          hostId: setupId,
          privateKey: setupKeys.privateKey,
          timestamp: new Date().toISOString(),
          nonce: randomUUID(),
        }),
      })
    ).status,
    403,
  );
  readOnlyPeer = false;
  report("actual-http-read-only-peer-denial");
  const enrolled = await approved({ kind: "enroll", connection: "default", hostId: receiverId });
  assert.equal(enrolled.propagation, "not-applicable");
  await providerDenied(() => receiver.read(ref, true));
  await providerDenied(() => receiver.read({ ...ref, projectId: prod.id }, true));
  report("real-identity-enrollment-grants-no-project-access");
  const grant = await approved({
    kind: "grant",
    connection: "default",
    hostId: receiverId,
    projectId: dev.id,
    role: "viewer",
    references: [ref],
  });
  assert(grant.referencesDelivered);
  const permissions = await actions.projectAccess("default", dev.id);
  assert(
    permissions.hosts.some(
      (entry) => entry.hostId === receiverId && entry.roles.includes("viewer"),
    ),
  );
  assert(!JSON.stringify(permissions).includes(value));
  report("explicit-provider-project-membership-inspection");
  await waitForGrant(async () => assert.equal(await receiver.read(ref, true), value));
  const sourceCredential = await receiver.connection();
  const reusableBefore = await admin.reusableIdentities();
  assert(reusableBefore.some((item) => item.identityId === enrolled.identityId));
  const inheritedReview = await actions.propose({
    kind: "enroll",
    connection: "default",
    hostId: sharedReceiverId,
    reuseIdentityId: enrolled.identityId,
  });
  assert(
    inheritedReview.inheritedAccess?.projects.some(
      (item) => item.projectId === dev.id && item.roles.includes("viewer"),
    ),
  );
  const shared = await approved({
    kind: "enroll",
    connection: "default",
    hostId: sharedReceiverId,
    reuseIdentityId: enrolled.identityId,
  });
  assert.equal(shared.identityId, enrolled.identityId);
  assert.equal((await admin.reusableIdentities()).length, reusableBefore.length);
  const sharedCredential = await sharedReceiver.connection();
  assert.equal(sharedCredential.clientId, sourceCredential.clientId);
  assert.notEqual(sharedCredential.clientSecret, sourceCredential.clientSecret);
  await waitForGrant(async () => assert.equal(await sharedReceiver.read(ref, true), value));
  await providerDenied(() => sharedReceiver.write(ref, "must-not-write"));
  await providerDenied(() => sharedReceiver.read({ ...ref, projectId: prod.id }, true));
  report(
    "real-shared-identity-enrollment-separate-client-secret-no-extra-identity-inherited-viewer-access",
  );
  await providerDenied(() => receiver.write(ref, "must-not-write"));
  await providerDenied(() => receiver.read({ ...ref, projectId: prod.id }, true));
  assert.deepEqual(await readPrivateJson(join(receiver.directory, "default.references.json")), {
    [dev.id]: [ref],
  });
  const sharedUrl = `${origin}/api/secrets/access/references?connection=default`;
  const sharedResponse = await fetch(sharedUrl);
  assert(sharedResponse.ok);
  assert.equal(sharedResponse.headers.get("cache-control"), "no-store");
  const sharedReferences = await sharedResponse.json();
  assert.deepEqual(sharedReferences, [ref]);
  assert(!JSON.stringify(sharedReferences).includes(value));
  const peerMetadata = await fetch(sharedUrl, {
    headers: signedRequestHeaders({
      targetUrl: sharedUrl,
      hostId: setupId,
      privateKey: setupKeys.privateKey,
      timestamp: new Date().toISOString(),
      nonce: randomUUID(),
    }),
  });
  assert.equal(peerMetadata.status, 403);
  report("delivered-reference-discovery-local-only-no-values-or-operator-credential");
  report("real-viewer-read-selected-reference-transfer-write-and-production-denials");
  await approved({
    kind: "grant",
    connection: "default",
    hostId: receiverId,
    projectId: dev.id,
    role: "member",
    references: [ref],
  });
  const replacement = randomUUID();
  await waitForGrant(async () => {
    await receiver.write(ref, replacement);
  });
  assert.equal(await receiver.read(ref, true), replacement);
  await waitForGrant(async () => {
    await sharedReceiver.write(ref, replacement);
  });
  assert.equal(await sharedReceiver.read(ref, true), replacement);
  report("real-shared-identity-grant-affects-both-hosts");
  report("real-explicit-member-write");
  const revoked = await approved({
    kind: "revoke",
    connection: "default",
    hostId: receiverId,
    projectId: dev.id,
  });
  assert(revoked.referencesDelivered);
  assert(
    (await actions.projectAccess("default", dev.id)).hosts.every((entry) => !entry.roles.length),
  );
  assert.deepEqual(await (await fetch(sharedUrl)).json(), []);
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      await receiver.read(ref, true);
    } catch (error) {
      if (error instanceof InfisicalError && [401, 403, 404].includes(error.status)) break;
      throw error;
    }
    assert(Date.now() < deadline, "Revocation not enforced within 60 seconds");
    await Bun.sleep(2000);
  }
  await approved({ kind: "revoke", connection: "default", hostId: receiverId, projectId: dev.id });
  await providerDenied(() => sharedReceiver.read(ref, true));
  assert.deepEqual(
    await readPrivateJson(join(sharedReceiver.directory, "default.references.json")),
    {},
  );
  report("real-shared-identity-revocation-denies-both-hosts-and-refreshes-both-caches");
  // Revoke just the second host's bootstrap; the first credential must still work.
  const enrolledHosts = await readPrivateJson<Record<string, { clientSecretId: string }>>(
    join(setup.directory, "default.enrollments.json"),
  );
  assert(enrolledHosts?.[sharedReceiverId].clientSecretId);
  await admin.revokeClientSecret(
    enrolled.identityId,
    enrolledHosts[sharedReceiverId].clientSecretId,
  );
  await providerDenied(() => sharedReceiver.refresh());
  await receiver.refresh();
  assert(await receiver.accessToken());
  report("real-host-client-secret-revocation-preserves-other-host-authentication");
  report("real-revocation-cloud-denial-and-idempotent-redelivery");
  assert.equal((await stat(receiver.directory)).mode & 0o777, 0o700);
  for (const file of await readdir(receiver.directory))
    if (file.endsWith(".json"))
      assert.equal((await stat(join(receiver.directory, file))).mode & 0o777, 0o600);
  const output = JSON.stringify(await actions.status());
  const recipientCredential = await receiver.connection();
  assert(!output.includes(recipientCredential.clientSecret));
  assert(!output.includes(value));
  assert(!(await readdir(receiver.directory)).some((name) => name.includes("operator")));
  assert(!(await readdir(setup.directory)).some((name) => name.includes("pending-")));
  report("private-state-redacted-status-no-operator-transfer", {
    provider: "Infisical Cloud",
    transport: "signed loopback HTTP, same physical host",
    humanApproval: "test double; actual Touch ID remains unverified",
  });
} finally {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const credential = await receiver.connection().catch(() => undefined);
  // Exact resources created by this run only. Retain state if cloud cleanup fails.
  if (credential?.identityId) {
    await receiver.disconnect();
    await sharedReceiver.disconnect();
    await admin.deleteIdentity(credential.identityId);
  }
  const pending = await readPrivateJson<{ identityId: string }>(
    join(setup.directory, `default.pending-${receiverId}.json`),
  );
  if (pending && pending.identityId !== credential?.identityId)
    await admin.deleteIdentity(pending.identityId);
  for (const project of projects) await admin.deleteProject(project);
  for (const runtime of [setup, receiver, sharedReceiver]) {
    const proxy = await readPrivateJson<{ pid: number }>(
      join(runtime.directory, "default.proxy.json"),
    );
    if (proxy) {
      try {
        process.kill(proxy.pid, "SIGTERM");
      } catch {
        /* Already stopped. */
      }
    }
  }
  await rm(directory, { recursive: true, force: true });
  report("disposable-cloud-and-local-resources-cleaned");
}
