/**
 * Route table for the `library` subsystem (Issue #9 item 5(a) rollout).
 * Covers every endpoint `daemon/src/library/http-routes.ts` handles today —
 * the library snapshot, setups/presets/compositions, skill sync/import/
 * translation, and MCP definition/activation management.
 *
 * `library` (GET /api/library) keeps the same phantom response type the
 * pre-migration client used (`LibrarySnapshotResponse`), matching the
 * `sessions`/`usage` pilot precedent of typing the base (non-fleet-extended)
 * shape even though the fleet-scope branch actually returns
 * `LibrarySnapshotResponse & FleetReadMeta` — this table entry only binds
 * the path/method, it does not change what the handler sends.
 *
 * `libraryMcpDefinitionBindingsRetired` (PUT .../bindings) responds with a
 * `410` retirement notice (`{ error: string }`) that has no corresponding
 * shared type and is never called by `client-library.ts`; its response type
 * is `unknown`.
 */

import { defineRoute } from "./api-routes";
import type {
  LibraryActionResponse,
  LibraryMcpActivationRequest,
  LibraryMcpDefinitionRequest,
  LibraryMcpDefinitionUpdateRequest,
  LibraryMcpForgetRequest,
  LibraryMcpSyncRequest,
  LibraryMcpToggleRequest,
  LibraryMcpYankRequest,
  LibraryPresetRequest,
  LibrarySetupApplyRequest,
  LibrarySetupRequest,
  LibrarySkillImportRequest,
  LibrarySkillSyncRequest,
  LibrarySkillTranslateRequest,
  LibrarySkillTranslationLinkSyncRequest,
  LibrarySnapshotResponse,
  LibraryTakeUnderManagementRequest,
} from "./index";

export const LIBRARY_ROUTES = {
  library: defineRoute<void, { scope?: "local" }, void, LibrarySnapshotResponse>(
    "GET",
    "/api/library",
  ),
  takeLibraryUnderManagement: defineRoute<
    void,
    void,
    LibraryTakeUnderManagementRequest,
    LibraryActionResponse
  >("POST", "/api/library/take-under-management"),
  previewLibraryComposition: defineRoute<void, void, LibrarySetupRequest, LibraryActionResponse>(
    "POST",
    "/api/library/compositions/preview",
  ),
  createLibrarySetup: defineRoute<void, void, LibrarySetupRequest, LibraryActionResponse>(
    "POST",
    "/api/library/setups",
  ),
  applyLibrarySetup: defineRoute<
    { setupId: string },
    void,
    LibrarySetupApplyRequest,
    LibraryActionResponse
  >("POST", "/api/library/setups/:setupId/apply"),
  createLibraryPreset: defineRoute<void, void, LibraryPresetRequest, LibraryActionResponse>(
    "POST",
    "/api/library/presets",
  ),
  updateLibraryPreset: defineRoute<
    { presetId: string },
    void,
    LibraryPresetRequest,
    LibraryActionResponse
  >("PATCH", "/api/library/presets/:presetId"),
  deleteLibraryPreset: defineRoute<{ presetId: string }, void, void, LibraryActionResponse>(
    "DELETE",
    "/api/library/presets/:presetId",
  ),
  syncLibrarySkill: defineRoute<
    { skillId: string },
    void,
    LibrarySkillSyncRequest,
    LibraryActionResponse
  >("POST", "/api/library/skills/:skillId/sync"),
  importLibrarySkill: defineRoute<
    { skillId: string },
    void,
    LibrarySkillImportRequest,
    LibraryActionResponse
  >("POST", "/api/library/skills/:skillId/import"),
  translateLibrarySkill: defineRoute<
    { skillId: string },
    void,
    LibrarySkillTranslateRequest,
    LibraryActionResponse
  >("POST", "/api/library/skills/:skillId/translate"),
  promoteLibrarySkillTranslation: defineRoute<
    { translationId: string },
    void,
    void,
    LibraryActionResponse
  >("POST", "/api/library/skill-translations/:translationId/promote"),
  syncLibrarySkillTranslationLink: defineRoute<
    { linkId: string },
    void,
    LibrarySkillTranslationLinkSyncRequest,
    LibraryActionResponse
  >("POST", "/api/library/skill-translation-links/:linkId/sync"),
  syncLibraryMcp: defineRoute<
    { mcpId: string },
    void,
    LibraryMcpSyncRequest,
    LibraryActionResponse
  >("POST", "/api/library/mcps/:mcpId/sync"),
  restartLibraryMcp: defineRoute<{ mcpId: string }, void, void, LibraryActionResponse>(
    "POST",
    "/api/library/mcps/:mcpId/restart",
  ),
  scanLibraryMcps: defineRoute<void, void, void, LibraryActionResponse>(
    "POST",
    "/api/library/mcps/scan",
  ),
  createLibraryMcpDefinition: defineRoute<
    void,
    void,
    LibraryMcpDefinitionRequest,
    LibraryActionResponse
  >("POST", "/api/library/mcp-definitions"),
  activateLibraryMcp: defineRoute<
    { definitionId: string },
    void,
    LibraryMcpActivationRequest,
    LibraryActionResponse
  >("POST", "/api/library/mcp-definitions/:definitionId/activate"),
  libraryMcpDefinitionBindingsRetired: defineRoute<{ definitionId: string }, void, void, unknown>(
    "PUT",
    "/api/library/mcp-definitions/:definitionId/bindings",
  ),
  updateLibraryMcpDefinition: defineRoute<
    { definitionId: string },
    void,
    LibraryMcpDefinitionUpdateRequest,
    LibraryActionResponse
  >("PATCH", "/api/library/mcp-definitions/:definitionId"),
  forgetLibraryMcpDefinition: defineRoute<
    { definitionId: string },
    void,
    LibraryMcpForgetRequest,
    LibraryActionResponse
  >("DELETE", "/api/library/mcp-definitions/:definitionId"),
  toggleLibraryMcpActivation: defineRoute<
    { activationId: string },
    void,
    LibraryMcpToggleRequest,
    LibraryActionResponse
  >("POST", "/api/library/mcp-activations/:activationId/toggle"),
  yankLibraryMcpActivation: defineRoute<
    { activationId: string },
    void,
    LibraryMcpYankRequest,
    LibraryActionResponse
  >("POST", "/api/library/mcp-activations/:activationId/yank"),
} as const;
