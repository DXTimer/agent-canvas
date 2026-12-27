import { randomUUID } from "node:crypto";
import type { SecretReference, IntegrationCredentialInputs } from "@agent-canvas/shared";
import {
  InfisicalError,
  InfisicalHostRuntime,
  validateSecretReference,
} from "../secrets/infisical-host-runtime";
import type {
  CredentialBackendProfile,
  HostCredentialBroker,
  SecretFields,
} from "./credential-broker";

/** Consumers always await I/O; synchronous test doubles remain useful for unit tests. */
export type ManagedCredentialBroker = Omit<HostCredentialBroker, "read" | "put" | "delete"> & {
  read(ref: string): SecretFields | Promise<SecretFields>;
  put(ref: string, fields: SecretFields): void | Promise<void>;
  delete(ref: string): void | Promise<void>;
  putInputs?(ref: string, fields: IntegrationCredentialInputs): Promise<void>;
};

const referencedFieldsFormat = "agent-canvas/credential-fields/v1";

export function validateCredentialInputs(fields: IntegrationCredentialInputs) {
  if (!fields || typeof fields !== "object" || Array.isArray(fields))
    throw new Error("Credential fields are invalid.");
  for (const value of Object.values(fields)) {
    if (typeof value === "string") {
      if (!value || value.length > 128 * 1024) throw new Error("Credential field is invalid.");
    } else {
      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        Object.keys(value).length !== 1 ||
        !Object.hasOwn(value, "secretReference")
      )
        throw new Error("Credential reference is invalid.");
      validateSecretReference(value.secretReference);
    }
  }
  if (Buffer.byteLength(JSON.stringify(fields)) > 256 * 1024)
    throw new Error("Credential bundle exceeds the size limit.");
}

const prefix = "infisical:v2:";
export function encodeCredentialReference(ref: SecretReference) {
  validateSecretReference(ref);
  return prefix + Buffer.from(JSON.stringify(ref)).toString("base64url");
}
export function decodeCredentialReference(value: string): SecretReference {
  if (!value.startsWith(prefix) || value.length > 4096)
    throw new Error(
      "Credential requires an Infisical reference; migrate the existing credential first.",
    );
  let ref: SecretReference;
  try {
    ref = JSON.parse(Buffer.from(value.slice(prefix.length), "base64url").toString("utf8"));
  } catch {
    throw new Error("Invalid Infisical credential reference.");
  }
  if (
    !ref ||
    typeof ref !== "object" ||
    [ref.connection, ref.projectId, ref.environment, ref.path, ref.key].some(
      (part) => typeof part !== "string",
    )
  )
    throw new Error("Invalid Infisical credential reference.");
  return validateSecretReference(ref);
}

export async function createManagedCredentialBroker(
  runtime: InfisicalHostRuntime,
  connection = "default",
) {
  let platformProjectId: string | undefined;
  let environment = "dev";
  let secretPath = "/";
  const profile: CredentialBackendProfile = {
    id: connection,
    kind: "infisical",
    location: "remote",
    hostBinding: "none",
    onlineRequired: false,
    bootstrap: "device_secret",
    capabilities: ["put", "read", "delete"],
  };
  const refresh = async () => {
    const status = await runtime.status(connection);
    if (!status.configured) {
      platformProjectId = undefined;
      return;
    }
    const config = await runtime.connection(connection);
    platformProjectId = config.platformProjectId;
    environment = config.platformEnvironment ?? "dev";
    secretPath = config.platformPath ?? "/";
  };
  await refresh();
  const resolveInputs = async (fields: IntegrationCredentialInputs): Promise<SecretFields> => {
    validateCredentialInputs(fields);
    const resolved: SecretFields = {};
    for (const [field, value] of Object.entries(fields)) {
      // Resolve the named secret with the ordinary runtime identity, never the setup operator.
      const secret =
        typeof value === "string" ? value : await runtime.read(value.secretReference, true);
      if (!secret || secret.length > 128 * 1024)
        throw new Error("Referenced credential is empty or too large.");
      resolved[field] = secret;
    }
    return resolved;
  };
  return {
    refresh,
    status: () => ({
      backend: "infisical" as const,
      available: Boolean(platformProjectId),
      hostBound: false,
      portable: true,
      defaultProfileId: connection,
      ...(!platformProjectId ? { reason: "Infisical setup required on this host." } : {}),
    }),
    profile: () => ({ ...profile, capabilities: [...profile.capabilities] }),
    profiles: () => [{ ...profile, capabilities: [...profile.capabilities] }],
    ownsRef: (ref: string) => {
      try {
        decodeCredentialReference(ref);
        return true;
      } catch {
        return false;
      }
    },
    profileIdForRef: (ref: string) => decodeCredentialReference(ref).connection,
    allocateRef(profileId = connection) {
      if (profileId !== connection || !platformProjectId)
        throw new Error("Infisical setup required on this host.");
      return encodeCredentialReference({
        connection,
        projectId: platformProjectId,
        environment,
        path: secretPath,
        key: `AGENT_CANVAS_${randomUUID().replaceAll("-", "_")}`,
      });
    },
    async put(ref: string, fields: SecretFields) {
      if (!fields || Object.values(fields).some((value) => typeof value !== "string"))
        throw new Error("Credential bundle fields must be strings.");
      const encoded = JSON.stringify(fields);
      if (Buffer.byteLength(encoded) > 256 * 1024)
        throw new Error("Credential bundle exceeds the size limit.");
      await runtime.write(decodeCredentialReference(ref), encoded);
    },
    async putInputs(ref: string, fields: IntegrationCredentialInputs) {
      validateCredentialInputs(fields);
      // Check reachability only after fulfillment has verified the exact human approval.
      const resolved = await resolveInputs(fields);
      for (const field of Object.keys(resolved)) resolved[field] = "";
      await runtime.write(
        decodeCredentialReference(ref),
        JSON.stringify({
          format: referencedFieldsFormat,
          fields,
        }),
      );
    },
    async read(ref: string): Promise<SecretFields> {
      const encoded = await runtime.read(decodeCredentialReference(ref));
      if (Buffer.byteLength(encoded) > 256 * 1024)
        throw new Error("Credential bundle exceeds the size limit.");
      let parsed: unknown;
      try {
        parsed = JSON.parse(encoded);
      } catch {
        throw new Error("Infisical credential bundle is not valid JSON.");
      }
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        "format" in parsed &&
        parsed.format === referencedFieldsFormat &&
        "fields" in parsed &&
        typeof parsed.fields === "object"
      ) {
        if (Object.keys(parsed).length !== 2)
          throw new Error("Infisical credential bundle has invalid fields.");
        return resolveInputs(parsed.fields as IntegrationCredentialInputs);
      }
      if (
        !parsed ||
        Array.isArray(parsed) ||
        typeof parsed !== "object" ||
        Object.values(parsed).some((value) => typeof value !== "string")
      )
        throw new Error("Infisical credential bundle has invalid fields.");
      return parsed as SecretFields;
    },
    async delete(ref: string) {
      try {
        await runtime.delete(decodeCredentialReference(ref));
      } catch (error) {
        if (!(error instanceof InfisicalError) || error.status !== 404) throw error;
      }
    },
  } satisfies ManagedCredentialBroker & { refresh(): Promise<void> };
}
