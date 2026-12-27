import { createHash } from "node:crypto";
import {
  RUNTIME_MODES_BY_TRANSPORT,
  canonicalWorkflowJson,
  type ProviderInstanceRecord,
  type ProviderTransport,
} from "@agent-canvas/shared";

export type ProviderLaunchExpectation = {
  transport: ProviderTransport;
  configDigest: string;
};

export function isProviderLaunchExpectation(value: unknown): value is ProviderLaunchExpectation {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.transport === "string" &&
    Object.hasOwn(RUNTIME_MODES_BY_TRANSPORT, candidate.transport) &&
    typeof candidate.configDigest === "string" &&
    /^[a-f0-9]{64}$/u.test(candidate.configDigest) &&
    Object.keys(candidate).every((key) => key === "transport" || key === "configDigest")
  );
}

export function providerInstanceConfigDigest(instance: Pick<ProviderInstanceRecord, "config">) {
  return createHash("sha256").update(canonicalWorkflowJson(instance.config)).digest("hex");
}

export function assertProviderLaunchExpectation(
  instance: ProviderInstanceRecord,
  expectation: ProviderLaunchExpectation | undefined,
) {
  if (!expectation) return;
  if (
    !instance.enabled ||
    instance.transport !== expectation.transport ||
    providerInstanceConfigDigest(instance) !== expectation.configDigest
  ) {
    throw new Error(
      `Provider ${instance.id} configuration drifted after its workflow execution snapshot was resolved.`,
    );
  }
}
