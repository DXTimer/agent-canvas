import type { McpLocation } from "./mcp-config";
import { importMcpLocationsToRegistry } from "./mcp-registry-import";
import {
  getMcpActivation,
  getMcpDefinition,
  deleteMcpDefinition,
  deleteMcpActivation,
  listMcpActivations,
  listMcpDefinitions,
  persistMcpActivation,
  persistMcpDefinition,
  type McpRegistryDatabase,
} from "./mcp-registry-store";
import type { McpDefinitionWithRawConfigs } from "./records";
import type { LibraryMcpActivation } from "@agent-canvas/shared";
import { migrateMcpDefinitionSecrets } from "./mcp-secret-migration";

export function createMcpRegistryAccess(db: McpRegistryDatabase, hostId: string) {
  migrateMcpDefinitionSecrets(db);
  return {
    listDefinitions() {
      return listMcpDefinitions(db);
    },

    getDefinition(definitionId: string) {
      const definition = getMcpDefinition(db, definitionId);
      return definition;
    },

    persistDefinition(definition: McpDefinitionWithRawConfigs) {
      persistMcpDefinition(db, definition);
    },

    listActivations(definitionId?: string) {
      return listMcpActivations(db, definitionId);
    },

    getActivation(activationId: string) {
      return getMcpActivation(db, activationId);
    },

    persistActivation(activation: LibraryMcpActivation) {
      persistMcpActivation(db, activation);
    },

    deleteActivation(activationId: string) {
      deleteMcpActivation(db, activationId);
    },

    deleteDefinition(definitionId: string) {
      deleteMcpDefinition(db, definitionId);
    },

    importLocations(locations: McpLocation[], seenAt: string) {
      importMcpLocationsToRegistry({
        locations,
        hostId,
        seenAt,
        getDefinition: (definitionId) => {
          const definition = getMcpDefinition(db, definitionId);
          return definition;
        },
        persistDefinition: (definition) => persistMcpDefinition(db, definition),
        persistActivation: (activation) => persistMcpActivation(db, activation),
      });
    },
  };
}
