import { readdir } from "node:fs/promises";
import type { SecretCatalog, SecretReference, SecretScope } from "@agent-canvas/shared";
import { InfisicalHostRuntime, validateSecretReference } from "./infisical-host-runtime";

/** Discover configured host scopes without loading an operator identity or secret values. */
export async function secretCatalog(
  runtime: InfisicalHostRuntime,
  sharedReferences: (connection: string) => Promise<SecretReference[]>,
): Promise<SecretCatalog> {
  const entries = await readdir(runtime.directory, { withFileTypes: true }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  });
  const scopes = new Map<string, SecretScope>();
  const references: SecretReference[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith(".identity.json")) continue;
    const connection = entry.name.slice(0, -".identity.json".length);
    const config = await runtime.connection(connection);
    const shared = await sharedReferences(connection);
    references.push(...shared);
    const candidates: SecretScope[] = shared.map(({ key: _key, ...scope }) => scope);
    if (config.platformProjectId)
      candidates.unshift({
        connection,
        projectId: config.platformProjectId,
        environment: config.platformEnvironment ?? "prod",
        path: config.platformPath ?? "/",
      });
    for (const candidate of candidates) {
      const { key: _key, ...scope } = validateSecretReference({ ...candidate, key: "validation" });
      scopes.set(JSON.stringify(scope), scope);
    }
  }
  return { scopes: [...scopes.values()], references };
}
