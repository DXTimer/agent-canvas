import type { SecretReference } from "./secret-environments";

/** A reference is approved as metadata; its value never passes through the authoring UI. */
export type IntegrationCredentialInput = string | { secretReference: SecretReference };
export type IntegrationCredentialInputs = Record<string, IntegrationCredentialInput>;
export type IntegrationCredentialRequirements = Record<string, IntegrationCredentialInputs>;

/** Keep legacy string-only approval bytes unchanged. */
export function canonicalIntegrationCredentialRequirements(
  requirements: IntegrationCredentialRequirements,
): IntegrationCredentialRequirements {
  return Object.fromEntries(
    Object.keys(requirements)
      .sort()
      .map((id) => [
        id,
        Object.fromEntries(
          Object.keys(requirements[id])
            .sort()
            .map((field) => {
              const value = requirements[id][field];
              if (typeof value === "string") return [field, value];
              const { connection, projectId, environment, path, key } = value.secretReference;
              return [
                field,
                { secretReference: { connection, projectId, environment, path, key } },
              ];
            }),
        ),
      ]),
  );
}
