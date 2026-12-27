import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { HostRecord, SecretAccessOperation, SecretAccessReview } from "@agent-canvas/shared";
import { signPayload } from "../auth/signing";
import { InfisicalHostRuntime } from "./infisical-host-runtime";
import { InfisicalManagement } from "./infisical-management";
import {
  createFleetSecretEndpoint,
  verifyFleetSecretResponse,
  type FleetSecretRequest,
} from "./fleet-secret-endpoint";
import { createSecretAccessActions, secretAccessPayloadDigest } from "./secret-access-actions";
import { readPrivateJson, withPrivateLock, writePrivateJson } from "./private-state";

// Unit contracts only: live provider + signed HTTP acceptance is separate.
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const keypair = () =>
  generateKeyPairSync("ed25519", {
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
class TestRuntime extends InfisicalHostRuntime {
  logins = 0;
  override async accessToken() {
    this.logins++;
    return "synthetic-token";
  }
  override async status(name = "default") {
    const result = await super.status(name);
    return {
      ...result,
      authentication: result.configured ? ("authenticated" as const) : ("setup-required" as const),
    };
  }
  override async refresh(name = "default") {
    return {
      ...(await this.status(name)),
      cache: "cleared",
      nextResolution: "cloud-fetch-required",
    };
  }
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "ac-secret-access-unit-"));
  roots.push(root);
  const runtime = new TestRuntime(join(root, "operator"));
  const recipient = new TestRuntime(join(root, "recipient"));
  await runtime.configure(
    "default",
    {
      siteUrl: "https://app.infisical.com",
      clientId: "operator-id",
      clientSecret: "operator-secret",
    },
    true,
  );
  await writePrivateJson(join(runtime.directory, "default.catalog.json"), {
    projects: [
      { id: "dev-project", name: "Development", purpose: "development" },
      { id: "prod-project", name: "Production", purpose: "production" },
    ],
  });
  const keys = keypair();
  const target: HostRecord = {
    id: "host-remote",
    name: "Remote",
    address: "http://127.0.0.1:9876",
    daemonVersion: "test",
    capabilities: [],
    lastSeen: new Date().toISOString(),
    status: "online",
    pairing: {
      state: "paired",
      pairedAt: "now",
      lastSeen: "now",
      address: "http://127.0.0.1:9876",
      publicKey: keys.publicKey,
    },
  };
  const local: HostRecord = { ...target, id: "host-local", name: "Local", reachableVia: "local" };
  const endpoint = createFleetSecretEndpoint({
    hostId: target.id,
    runtime: recipient,
    signReceipt: (value) => signPayload(keys.privateKey, value),
    assertLocalWritable: () => undefined,
  });
  const localEndpoint = createFleetSecretEndpoint({
    hostId: local.id,
    runtime,
    signReceipt: (value) => signPayload(keys.privateKey, value),
    assertLocalWritable: () => undefined,
  });
  const calls: Array<Record<string, unknown>> = [];
  let created = 0;
  let reused = 0;
  let afterCredential: (() => Promise<void>) | undefined;
  const sharedAccess = {
    identityId: "shared-identity",
    name: "Shared runtime",
    projects: [{ projectId: "prod-project", name: "Production", roles: ["viewer"] }],
  };
  let failAfterDelivery = false;
  let corruptReceipt = false;
  let afterStatus: (() => void) | undefined;
  class Management extends InfisicalManagement {
    override async reusableIdentities() {
      return [{ identityId: sharedAccess.identityId, name: sharedAccess.name }];
    }
    override async identityAccess(identityId: string) {
      if (identityId !== sharedAccess.identityId)
        throw new Error("Not a reusable runtime identity");
      return structuredClone(sharedAccess);
    }
    override async reuseHostIdentity(identityId: string) {
      await this.identityAccess(identityId);
      reused++;
      await afterCredential?.();
      return {
        identityId,
        clientId: "shared-client",
        clientSecret: `shared-bootstrap-${reused}`,
        clientSecretId: `shared-secret-${reused}`,
      };
    }
    override async revokeClientSecret(identityId: string, clientSecretId: string) {
      calls.push({ kind: "revoke-bootstrap", identityId, clientSecretId });
    }
    override async deleteIdentity(identityId: string) {
      calls.push({ kind: "delete-identity", identityId });
    }
    override async projectMemberships(projectId: string) {
      calls.push({ kind: "membership-read", projectId });
      const last = [...calls]
        .reverse()
        .find(
          (entry) =>
            entry.projectId === projectId && ["grant", "revoke"].includes(String(entry.kind)),
        );
      return last?.kind === "grant"
        ? [
            {
              identityId: String(last.identityId),
              roles: [{ role: String(last.role) }],
              identity: { name: "Runtime identity" },
            },
          ]
        : [];
    }
    override async organizationId() {
      return "org";
    }
    override async createHostIdentity() {
      created++;
      return {
        identityId: `identity-${created}`,
        clientId: `client-${created}`,
        clientSecret: `bootstrap-${created}`,
        clientSecretId: `secret-${created}`,
      };
    }
    override async grantProjectAccess(
      identityId: string,
      projectId: string,
      role: "viewer" | "member" | "no-access" = "viewer",
    ) {
      calls.push({ kind: "grant", identityId, projectId, role });
      return {
        identityId,
        projectId,
        role,
        authorizationBoundary: "project",
        propagation: "pending-provider-enforcement",
      };
    }
    override async revokeProjectAccess(identityId: string, projectId: string) {
      calls.push({ kind: "revoke", identityId, projectId });
    }
  }
  const actions = createSecretAccessActions({
    hostId: local.id,
    runtime,
    hosts: () => [local, target],
    management: () => new Management(runtime),
    assertLocalWritable: () => undefined,
    assertHostWritable: (host) => {
      if (host.pairing?.readOnly) throw new Error("Read-only host");
    },
    localEndpoint,
    fetchSignedJson: async <T>(
      _host: HostRecord,
      _url: string,
      _timeout?: number,
      init?: RequestInit,
    ): Promise<T> => {
      expect(init?.redirect).toBe("error");
      const input = JSON.parse(String(init?.body)) as FleetSecretRequest;
      const response = await endpoint(local.id, input);
      if (input.kind === "status") afterStatus?.();
      if (failAfterDelivery && input.kind === "enroll")
        throw new Error("Simulated lost acknowledgement");
      if (corruptReceipt) response.signature = "invalid";
      return response as T;
    },
  });
  actions.setApprovalVerifier(async (_origin, review) => ({
    action: "manage_secret_access",
    targetHostId: review.operation.hostId,
    authorizationRequestId: review.id,
    credentialId: "human",
  }));
  const input = (review: SecretAccessReview) => ({
    challengeId: "challenge",
    presenceResponse: {},
    actionDigest: "a".repeat(64),
    payloadSalt: "b".repeat(64),
    payloadDigest: secretAccessPayloadDigest("b".repeat(64), review),
  });
  const approve = async (operation: SecretAccessOperation) => {
    const review = await actions.propose(operation);
    return actions.approve("http://localhost:5173", review.id, input(review));
  };
  const enroll = () => approve({ kind: "enroll", hostId: target.id, connection: "default" });
  const grant = (role: "viewer" | "member" = "viewer"): SecretAccessOperation => ({
    kind: "grant",
    hostId: target.id,
    connection: "default",
    projectId: "dev-project",
    role,
    references: [
      {
        connection: "default",
        projectId: "dev-project",
        environment: "dev",
        path: "/",
        key: "SELECTED",
      },
    ],
  });
  return {
    root,
    runtime,
    recipient,
    endpoint,
    actions,
    target,
    calls,
    approve,
    input,
    enroll,
    grant,
    created: () => created,
    reused: () => reused,
    sharedAccess,
    afterCredential: (callback: () => Promise<void>) => {
      afterCredential = callback;
    },
    loseAck: (value: boolean) => {
      failAfterDelivery = value;
    },
    corrupt: () => {
      corruptReceipt = true;
    },
    afterStatus: (callback: () => void) => {
      afterStatus = callback;
    },
  };
}

test("project permissions are an explicit metadata check limited to managed projects and enrolled hosts", async () => {
  const f = await fixture();
  await f.enroll();
  await f.approve(f.grant());
  await f.actions.status();
  expect(f.calls.some((call) => call.kind === "membership-read")).toBe(false);
  const result = await f.actions.projectAccess("default", "dev-project");
  expect(result.hosts.find((host) => host.hostId === f.target.id)?.roles).toEqual(["viewer"]);
  expect(result.hosts.find((host) => host.hostId === "host-local")?.identityId).toBeUndefined();
  expect(result.checkedAt).toBeTruthy();
  const before = f.calls.length;
  await expect(f.actions.projectAccess("default", "unknown-project")).rejects.toThrow("managed");
  expect(f.calls).toHaveLength(before);
});

test("reuse reviews inherited production access, creates only a host client secret, and never copies the source bootstrap", async () => {
  const f = await fixture();
  await f.runtime.configure("default", {
    siteUrl: "https://app.infisical.com",
    identityId: "shared-identity",
    clientId: "shared-client",
    clientSecret: "source-bootstrap",
  });
  expect(await f.actions.identities()).toEqual([
    { identityId: "shared-identity", name: "Shared runtime" },
  ]);
  const operation: SecretAccessOperation = {
    kind: "enroll",
    connection: "default",
    hostId: f.target.id,
    reuseIdentityId: "shared-identity",
  };
  const review = await f.actions.propose(operation);
  expect(review.inheritedAccess).toEqual(f.sharedAccess);
  expect(review.affectedHosts).toEqual([{ hostId: "host-local", name: "Local" }]);
  const tampered = structuredClone(review);
  tampered.inheritedAccess!.projects = [];
  await expect(f.actions.approve("origin", review.id, f.input(tampered))).rejects.toThrow(
    "exact reviewed",
  );
  const result = await f.actions.approve("origin", review.id, f.input(review));
  expect(result.identityId).toBe("shared-identity");
  expect(f.created()).toBe(0);
  expect(f.reused()).toBe(1);
  expect((await f.recipient.connection()).clientSecret).toBe("shared-bootstrap-1");
  expect((await f.runtime.connection()).clientSecret).toBe("source-bootstrap");
  expect(JSON.stringify(await f.actions.status())).not.toContain("bootstrap");
  const recorded = await readPrivateJson<Record<string, { clientSecretId: string }>>(
    join(f.runtime.directory, "default.enrollments.json"),
  );
  expect(recorded?.[f.target.id].clientSecretId).toBe("shared-secret-1");
});

test("reuse refuses changed permission reviews and unsafe identities before issuing credentials", async () => {
  const f = await fixture();
  const operation: SecretAccessOperation = {
    kind: "enroll",
    connection: "default",
    hostId: f.target.id,
    reuseIdentityId: "shared-identity",
  };
  const review = await f.actions.propose(operation);
  f.sharedAccess.projects[0].roles = ["member"];
  await expect(f.actions.approve("origin", review.id, f.input(review))).rejects.toThrow(
    "permissions changed",
  );
  await expect(f.actions.propose({ ...operation, reuseIdentityId: "admin" })).rejects.toThrow(
    "Not a reusable",
  );
  expect(f.created()).toBe(0);
  expect(f.reused()).toBe(0);
});

test("reuse retries delivery without issuing more client secrets or switching identities", async () => {
  const f = await fixture();
  const operation: SecretAccessOperation = {
    kind: "enroll",
    connection: "default",
    hostId: f.target.id,
    reuseIdentityId: "shared-identity",
  };
  f.loseAck(true);
  await expect(f.approve(operation)).rejects.toThrow("retrying");
  expect(f.reused()).toBe(1);
  await expect(f.enroll()).rejects.toThrow("different identity choice");
  f.loseAck(false);
  await f.approve(operation);
  expect(f.reused()).toBe(1);
  expect(f.created()).toBe(0);
});

test("failed reuse persistence revokes only the new client secret, never the shared identity", async () => {
  const f = await fixture();
  f.afterCredential(() => mkdir(join(f.runtime.directory, "default.pending-host-remote.json")));
  await expect(
    f.approve({
      kind: "enroll",
      connection: "default",
      hostId: f.target.id,
      reuseIdentityId: "shared-identity",
    }),
  ).rejects.toThrow("undistributed credential");
  expect(f.calls).toEqual([
    { kind: "revoke-bootstrap", identityId: "shared-identity", clientSecretId: "shared-secret-1" },
  ]);
  expect((await f.recipient.status()).configured).toBe(false);
});

test("shared grants and revocations identify every known host and revoke metadata across the group", async () => {
  const f = await fixture();
  await f.runtime.configure("default", {
    siteUrl: "https://app.infisical.com",
    identityId: "shared-identity",
    clientId: "shared-client",
    clientSecret: "source-bootstrap",
  });
  await f.approve({
    kind: "enroll",
    connection: "default",
    hostId: f.target.id,
    reuseIdentityId: "shared-identity",
  });
  const review = await f.actions.propose(f.grant());
  expect(review.affectedHosts?.map((host) => host.hostId)).toEqual(["host-local", "host-remote"]);
  const granted = await f.actions.approve("origin", review.id, f.input(review));
  expect(granted.warning).toContain("shared identity");
  await writePrivateJson(join(f.runtime.directory, "default.references.json"), {
    "dev-project": ["metadata"],
  });
  const result = await f.approve({
    kind: "revoke",
    connection: "default",
    hostId: f.target.id,
    projectId: "dev-project",
  });
  expect(result.referencesDelivered).toBe(true);
  for (const runtime of [f.runtime, f.recipient])
    expect(
      await readPrivateJson<Record<string, unknown>>(
        join(runtime.directory, "default.references.json"),
      ),
    ).toEqual({});
});

test("a changed shared host group invalidates an outstanding grant approval", async () => {
  const f = await fixture();
  await f.enroll();
  const review = await f.actions.propose(f.grant());
  await f.runtime.configure("default", {
    siteUrl: "https://app.infisical.com",
    identityId: "identity-1",
    clientId: "client",
    clientSecret: "new-client",
  });
  await expect(f.actions.approve("origin", review.id, f.input(review))).rejects.toThrow(
    "Hosts sharing this identity changed",
  );
  expect(f.calls).toEqual([]);
});

test("shared reference discovery reads local metadata without authenticating or loading cloud values", async () => {
  const f = await fixture();
  expect(await f.actions.references()).toEqual([]);
  const operation = f.grant();
  if (operation.kind !== "grant") throw new Error("Expected a grant fixture.");
  const ref = operation.references[0];
  await writePrivateJson(join(f.runtime.directory, "default.references.json"), {
    "dev-project": [ref, ref],
  });
  expect(await f.actions.references()).toEqual([ref]);
  expect(f.runtime.logins).toBe(0);
  expect(f.calls).toEqual([]);
  await expect(f.actions.references("../outside")).rejects.toThrow();
  for (const malformed of [
    { "dev-project": [{ ...ref, value: "must-never-return" }] },
    { "another-project": [ref] },
    { "dev-project": [{ ...ref, connection: "another" }] },
    { "dev-project": {} },
  ]) {
    await writePrivateJson(join(f.runtime.directory, "default.references.json"), malformed);
    await expect(f.actions.references()).rejects.toThrow();
  }
});

test("enrollment creates one separate identity, grants nothing, and returns only redacted metadata", async () => {
  const f = await fixture();
  const result = await f.enroll();
  expect(f.created()).toBe(1);
  expect(f.calls).toEqual([]);
  expect(result.identityId).toBe("identity-1");
  const credential = await f.recipient.connection();
  expect(credential.clientSecret).toBe("bootstrap-1");
  expect(credential.clientSecret).not.toBe("operator-secret");
  expect(JSON.stringify(result)).not.toContain("bootstrap-");
  expect((await stat(join(f.recipient.directory, "default.identity.json"))).mode & 0o777).toBe(
    0o600,
  );
  expect((await stat(f.recipient.directory)).mode & 0o777).toBe(0o700);
  expect((await readdir(f.runtime.directory)).some((name) => name.includes("pending-"))).toBe(
    false,
  );
});
test("lost acknowledgement retries the same protected bootstrap without duplicate identities", async () => {
  const f = await fixture();
  f.loseAck(true);
  await expect(f.enroll()).rejects.toThrow("retrying");
  expect(f.created()).toBe(1);
  expect(
    (await stat(join(f.runtime.directory, "default.pending-host-remote.json"))).mode & 0o777,
  ).toBe(0o600);
  f.loseAck(false);
  await f.enroll();
  expect(f.created()).toBe(1);
});
test("paired does not mean enrolled; grants require recorded runtime identity", async () => {
  const f = await fixture();
  await expect(f.actions.propose(f.grant())).rejects.toThrow("Enroll this host");
  expect(f.calls).toEqual([]);
});
test("Viewer grant sends selected references, no values, and revocation removes them", async () => {
  const f = await fixture();
  await f.enroll();
  expect((await f.approve(f.grant())).referencesDelivered).toBe(true);
  expect(f.calls[0]).toEqual({
    kind: "grant",
    identityId: "identity-1",
    projectId: "dev-project",
    role: "viewer",
  });
  const file = join(f.recipient.directory, "default.references.json");
  expect(await readPrivateJson<Record<string, unknown>>(file)).toEqual({
    "dev-project": (f.grant() as Extract<SecretAccessOperation, { kind: "grant" }>).references,
  });
  expect(await readFile(file, "utf8")).not.toContain("bootstrap");
  await f.approve({
    kind: "revoke",
    hostId: f.target.id,
    connection: "default",
    projectId: "dev-project",
  });
  expect(await readPrivateJson<Record<string, unknown>>(file)).toEqual({});
  expect(f.calls.at(-1)?.kind).toBe("revoke");
});
test("Member writes are explicit, while unknown projects and cross-project references are refused", async () => {
  const f = await fixture();
  await f.enroll();
  await f.approve(f.grant("member"));
  expect(f.calls.at(-1)?.role).toBe("member");
  await expect(
    f.actions.propose({ ...f.grant(), projectId: "unknown" } as SecretAccessOperation),
  ).rejects.toThrow("managed catalog");
  await expect(
    f.actions.propose({
      ...f.grant(),
      references: [
        {
          connection: "default",
          projectId: "prod-project",
          environment: "dev",
          path: "/",
          key: "WRONG",
        },
      ],
    } as SecretAccessOperation),
  ).rejects.toThrow("granted project");
});
test("approval is payload-bound, required, and cannot be replayed", async () => {
  const f = await fixture();
  const proposal = await f.actions.propose({
    kind: "enroll",
    connection: "default",
    hostId: f.target.id,
  });
  await expect(
    f.actions.approve("origin", proposal.id, {
      ...f.input(proposal),
      payloadDigest: "0".repeat(64),
    }),
  ).rejects.toThrow("exact reviewed");
  expect(f.created()).toBe(0);
  await f.actions.approve("origin", proposal.id, f.input(proposal));
  await expect(f.actions.approve("origin", proposal.id, f.input(proposal))).rejects.toThrow(
    "already used",
  );
  expect(f.created()).toBe(1);
});
test("read-only hosts and changed pairing keys cannot be enrolled", async () => {
  const f = await fixture();
  f.target.pairing!.readOnly = true;
  await expect(f.enroll()).rejects.toThrow("Read-only");
  f.target.pairing!.readOnly = false;
  const proposal = await f.actions.propose({
    kind: "enroll",
    connection: "default",
    hostId: f.target.id,
  });
  f.target.pairing!.publicKey = keypair().publicKey;
  await expect(f.actions.approve("origin", proposal.id, f.input(proposal))).rejects.toThrow(
    "changed during approval",
  );
  expect(f.created()).toBe(0);
});
test("an unauthenticated recipient receipt prevents even creating bootstrap material", async () => {
  const f = await fixture();
  f.corrupt();
  await expect(f.enroll()).rejects.toThrow("authenticated");
  expect(f.created()).toBe(0);
});
test("receiving endpoint refuses identity replacement and another controller", async () => {
  const f = await fixture();
  await f.enroll();
  const config = await f.recipient.connection();
  await expect(
    f.endpoint("different-controller", {
      kind: "enroll",
      hostId: f.target.id,
      connection: "default",
      nonce: randomUUID(),
      config: { ...config, identityId: "evil", productionProjectIds: [] },
    }),
  ).rejects.toThrow("enrolling setup host");
  await expect(
    f.endpoint("host-local", {
      kind: "enroll",
      hostId: f.target.id,
      connection: "default",
      nonce: randomUUID(),
      config: { ...config, identityId: "different", productionProjectIds: [] },
    }),
  ).rejects.toThrow("cannot replace");
});
test("signed receipts bind recipient, connection and nonce", async () => {
  const f = await fixture();
  const request: FleetSecretRequest = {
    kind: "status",
    connection: "default",
    hostId: f.target.id,
    nonce: randomUUID(),
  };
  const result = await f.endpoint("host-local", request);
  expect(
    verifyFleetSecretResponse(result, request, f.target.pairing!.publicKey!).status.configured,
  ).toBe(false);
  expect(() =>
    verifyFleetSecretResponse(
      result,
      { ...request, nonce: randomUUID() },
      f.target.pairing!.publicKey!,
    ),
  ).toThrow("does not match");
});

test("revocation can remove known cloud access even when a host becomes read-only", async () => {
  const f = await fixture();
  await f.enroll();
  await f.approve(f.grant());
  f.target.pairing!.readOnly = true;
  await f.approve({
    kind: "revoke",
    connection: "default",
    hostId: f.target.id,
    projectId: "dev-project",
  });
  expect(f.calls.at(-1)?.kind).toBe("revoke");
});
test("host identity changes prevent a new cloud grant", async () => {
  const f = await fixture();
  await f.enroll();
  await f.recipient.configure("default", {
    ...(await f.recipient.connection()),
    identityId: "replacement",
  });
  await expect(f.approve(f.grant())).rejects.toThrow("identity changed");
  expect(f.calls).toEqual([]);
});

test("a host made read-only during recipient verification gets no cloud grant", async () => {
  const f = await fixture();
  await f.enroll();
  f.afterStatus(() => {
    f.target.pairing!.readOnly = true;
  });
  await expect(f.approve(f.grant())).rejects.toThrow("Read-only");
  expect(f.calls).toEqual([]);
});

test("a host trust change while waiting for the management lock invalidates approval", async () => {
  const f = await fixture();
  const proposal = await f.actions.propose({
    kind: "enroll",
    connection: "default",
    hostId: f.target.id,
  });
  let approved!: () => void;
  const approvalChecked = new Promise<void>((resolve) => {
    approved = resolve;
  });
  f.actions.setApprovalVerifier(async (_origin, review) => {
    approved();
    return {
      action: "manage_secret_access",
      targetHostId: review.operation.hostId,
      authorizationRequestId: review.id,
      credentialId: "human",
    };
  });
  let execution!: Promise<unknown>;
  await withPrivateLock(f.runtime.directory, "default-fleet-management", async () => {
    execution = f.actions.approve("origin", proposal.id, f.input(proposal));
    await approvalChecked;
    // Yield until the proposal has been consumed and execution is waiting on our lock.
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        f.actions.review(proposal.id);
      } catch {
        break;
      }
      await Bun.sleep(1);
    }
    expect(() => f.actions.review(proposal.id)).toThrow("already used");
    f.target.address = "http://127.0.0.1:4321";
  });
  await expect(execution).rejects.toThrow("target changed after review");
  expect(f.created()).toBe(0);
});
