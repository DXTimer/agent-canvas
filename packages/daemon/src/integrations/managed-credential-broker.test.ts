import { expect, test } from "bun:test";
import type { SecretReference } from "@agent-canvas/shared";
import { canonicalIntegrationCredentialRequirements } from "@agent-canvas/shared";
import { InfisicalHostRuntime } from "../secrets/infisical-host-runtime";
import {
  createManagedCredentialBroker,
  encodeCredentialReference,
} from "./managed-credential-broker";
import { secretPayloadDigest } from "./fulfillment";
import { fulfillIntegrationAuthorizationRequestSchema } from "@agent-canvas/shared/schemas/human-control";

const source: SecretReference = {
  connection: "default",
  projectId: "credentials",
  environment: "prod",
  path: "/",
  key: "GH_TOKEN",
};
class MemoryRuntime extends InfisicalHostRuntime {
  records = new Map<string, string>();
  reads: Array<{ key: string; fresh: boolean; operator: boolean }> = [];
  override async status() {
    return { configured: true } as Awaited<ReturnType<InfisicalHostRuntime["status"]>>;
  }
  override async connection() {
    return {
      siteUrl: "https://provider.invalid",
      clientId: "synthetic",
      clientSecret: "synthetic",
      platformProjectId: source.projectId,
      platformEnvironment: "prod",
      platformPath: "/",
    };
  }
  override async read(ref: SecretReference, fresh = false, operator = false) {
    this.reads.push({ key: ref.key, fresh, operator });
    const value = this.records.get(encodeCredentialReference(ref));
    if (value === undefined) throw new Error("Secret unavailable.");
    return value;
  }
  override async write(ref: SecretReference, value: string) {
    this.records.set(encodeCredentialReference(ref), value);
  }
  override async delete(ref: SecretReference) {
    this.records.delete(encodeCredentialReference(ref));
  }
}

test("references follow rotation without copying the source and revocation preserves it", async () => {
  const runtime = new MemoryRuntime("/unused");
  await runtime.write(source, "synthetic-token-one");
  const broker = await createManagedCredentialBroker(runtime);
  const ref = broker.allocateRef();
  await broker.putInputs(ref, {
    token: { secretReference: source },
    webhookSecret: "synthetic-signature-secret",
  });
  expect(runtime.records.get(ref)).not.toContain("synthetic-token-one");
  expect((await broker.read(ref)).token).toBe("synthetic-token-one");
  await runtime.write(source, "synthetic-token-two");
  expect((await broker.read(ref)).token).toBe("synthetic-token-two");
  expect(
    runtime.reads
      .filter((read) => read.key === source.key)
      .every((read) => read.fresh && !read.operator),
  ).toBe(true);
  await broker.delete(ref);
  expect(await runtime.read(source)).toBe("synthetic-token-two");
});

test("legacy literal bundles remain readable and missing references fail closed", async () => {
  const runtime = new MemoryRuntime("/unused");
  const broker = await createManagedCredentialBroker(runtime);
  const legacy = broker.allocateRef();
  await broker.put(legacy, { token: "synthetic-literal" });
  expect(await broker.read(legacy)).toEqual({ token: "synthetic-literal" });
  const ref = broker.allocateRef();
  await expect(broker.putInputs(ref, { token: { secretReference: source } })).rejects.toThrow(
    "unavailable",
  );
  expect(runtime.records.has(ref)).toBe(false);
  await runtime.write(source, "synthetic-token");
  await broker.putInputs(ref, { token: { secretReference: source } });
  await runtime.delete(source);
  await expect(broker.read(ref)).rejects.toThrow("unavailable");
});

test("approval commits to every reference field and retains legacy canonical bytes", () => {
  const salt = "a".repeat(64);
  const inputs = { requirement: { token: { secretReference: source } } };
  const digest = secretPayloadDigest(salt, inputs, "default");
  for (const field of ["connection", "projectId", "environment", "path", "key"] as const) {
    expect(
      secretPayloadDigest(
        salt,
        {
          requirement: {
            token: { secretReference: { ...source, [field]: `${source[field]}other` } },
          },
        },
        "default",
      ),
    ).not.toBe(digest);
  }
  expect(
    canonicalIntegrationCredentialRequirements({
      b: { z: "last", a: "first" },
      a: { token: "literal" },
    }),
  ).toEqual({ a: { token: "literal" }, b: { a: "first", z: "last" } });
  const payload = {
    challengeId: "challenge",
    presenceResponse: {},
    actionDigest: digest,
    payloadSalt: salt,
    requirements: inputs,
  };
  expect(fulfillIntegrationAuthorizationRequestSchema.safeParse(payload).success).toBe(true);
  expect(
    fulfillIntegrationAuthorizationRequestSchema.safeParse({
      ...payload,
      requirements: { requirement: { token: { secretReference: { ...source, value: "hidden" } } } },
    }).success,
  ).toBe(false);
});
