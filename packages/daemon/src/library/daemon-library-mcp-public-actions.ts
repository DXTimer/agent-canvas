import type {
  LibraryActionResponse,
  LibraryMcpActivationRequest,
  LibraryMcpDefinitionRequest,
  LibraryMcpDefinitionUpdateRequest,
  LibraryMcpForgetRequest,
  LibraryMcpSyncRequest,
  LibraryMcpToggleRequest,
  LibraryMcpYankRequest,
  LibrarySnapshotResponse,
} from "@agent-canvas/shared";
import type { McpLocation } from "./mcp-config";
import type { McpPayload } from "./mcp-portable-payload";

type LibraryMcpActions = {
  createDefinition: (request: LibraryMcpDefinitionRequest) => Promise<LibraryActionResponse>;
  updateDefinition: (
    definitionId: string,
    request: LibraryMcpDefinitionUpdateRequest,
  ) => Promise<LibraryActionResponse>;
  activate: (
    definitionId: string,
    request: LibraryMcpActivationRequest,
  ) => Promise<LibraryActionResponse>;
  yank: (activationId: string, request?: LibraryMcpYankRequest) => Promise<LibraryActionResponse>;
  toggle: (
    activationId: string,
    request: LibraryMcpToggleRequest,
  ) => Promise<LibraryActionResponse>;
  forgetDefinition: (
    definitionId: string,
    request?: LibraryMcpForgetRequest,
  ) => Promise<LibraryActionResponse>;
  restart: (mcpId: string) => Promise<LibraryActionResponse>;
};

type LibraryPayloadSyncActions = {
  syncMcp: (
    mcpId: string,
    request?: LibraryMcpSyncRequest & { source?: McpPayload },
  ) => Promise<LibraryActionResponse>;
};

export function createDaemonLibraryMcpPublicActions({
  libraryMcpActions,
  libraryPayloadSyncActions,
  discoverLocalMcps,
  importMcpLocationsToRegistry,
  fleetLibrary,
}: {
  libraryMcpActions: LibraryMcpActions;
  libraryPayloadSyncActions: LibraryPayloadSyncActions;
  discoverLocalMcps: () => McpLocation[];
  importMcpLocationsToRegistry: (locations: McpLocation[]) => void;
  fleetLibrary: () => Promise<LibrarySnapshotResponse>;
}) {
  async function syncLibraryMcp(
    mcpId: string,
    request: LibraryMcpSyncRequest & { source?: McpPayload } = {},
  ): Promise<LibraryActionResponse> {
    return libraryPayloadSyncActions.syncMcp(mcpId, request);
  }

  async function scanLibraryMcps(): Promise<LibraryActionResponse> {
    importMcpLocationsToRegistry(discoverLocalMcps());
    return { library: await fleetLibrary() };
  }

  async function createLibraryMcpDefinition(
    request: LibraryMcpDefinitionRequest,
  ): Promise<LibraryActionResponse> {
    return libraryMcpActions.createDefinition(request);
  }

  async function updateLibraryMcpDefinition(
    definitionId: string,
    request: LibraryMcpDefinitionUpdateRequest,
  ): Promise<LibraryActionResponse> {
    return libraryMcpActions.updateDefinition(definitionId, request);
  }

  async function activateLibraryMcp(
    definitionId: string,
    request: LibraryMcpActivationRequest,
  ): Promise<LibraryActionResponse> {
    return libraryMcpActions.activate(definitionId, request);
  }

  async function yankLibraryMcpActivation(
    activationId: string,
    request: LibraryMcpYankRequest = {},
  ): Promise<LibraryActionResponse> {
    return libraryMcpActions.yank(activationId, request);
  }

  async function toggleLibraryMcpActivation(
    activationId: string,
    request: LibraryMcpToggleRequest,
  ): Promise<LibraryActionResponse> {
    return libraryMcpActions.toggle(activationId, request);
  }

  async function forgetLibraryMcpDefinition(
    definitionId: string,
    request: LibraryMcpForgetRequest = {},
  ): Promise<LibraryActionResponse> {
    return libraryMcpActions.forgetDefinition(definitionId, request);
  }

  async function restartLibraryMcp(mcpId: string): Promise<LibraryActionResponse> {
    return libraryMcpActions.restart(mcpId);
  }

  return {
    syncLibraryMcp,
    restartLibraryMcp,
    scanLibraryMcps,
    createLibraryMcpDefinition,
    activateLibraryMcp,
    updateLibraryMcpDefinition,
    forgetLibraryMcpDefinition,
    toggleLibraryMcpActivation,
    yankLibraryMcpActivation,
  };
}
