import type { BrowserActionContextPort } from "./browser-actions";
import type { TrackedBrowserTargetRegistry } from "./tracked-browser-targets";

export type BrowserTargetCatalogEntryV1 = {
  version: 1;
  targetId: string;
  contextId: string;
  trackedHtmlPath: string;
  availability: "context_available" | "context_unavailable";
};

export type BrowserTargetCatalogV1 = {
  version: 1;
  targets: readonly BrowserTargetCatalogEntryV1[];
};

export type BrowserTargetCatalog = {
  list(): Promise<BrowserTargetCatalogV1>;
};

/**
 * Read-only authoring discovery for trusted browser targets.
 *
 * Availability deliberately means only that the configured context currently
 * resolves to an exact Git revision. Exact source bytes, marker, digest, and
 * serving URL remain resolution-time authority and never cross this seam.
 */
export function createBrowserTargetCatalog(input: {
  contexts: BrowserActionContextPort;
  registry: Pick<TrackedBrowserTargetRegistry, "configuredTargets">;
}): BrowserTargetCatalog {
  return {
    list: async () => ({
      version: 1,
      targets: await Promise.all(
        input.registry.configuredTargets().map(async (definition) => {
          let availability: BrowserTargetCatalogEntryV1["availability"] = "context_unavailable";
          try {
            const context = await input.contexts.resolve({ contextId: definition.contextId });
            if (
              context.contextId === definition.contextId &&
              /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(context.contextRevisionId)
            ) {
              availability = "context_available";
            }
          } catch {
            // Discovery is a sanitized read model; resolution retains diagnostic authority.
          }
          return {
            version: 1 as const,
            targetId: definition.targetId,
            contextId: definition.contextId,
            trackedHtmlPath: definition.trackedHtmlPath,
            availability,
          };
        }),
      ),
    }),
  };
}
