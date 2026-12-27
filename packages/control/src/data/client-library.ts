import type {
  LibraryMcpActivationRequest,
  LibraryMcpDefinitionRequest,
  LibraryMcpDefinitionUpdateRequest,
  LibraryMcpForgetRequest,
  LibraryMcpSyncRequest,
  LibraryMcpToggleRequest,
  LibraryMcpYankRequest,
  LibrarySkillImportRequest,
  LibraryPresetRequest,
  LibrarySetupRequest,
  LibrarySetupApplyRequest,
  LibrarySkillSyncRequest,
  LibrarySkillTranslationLinkSyncRequest,
  LibrarySkillTranslateRequest,
  LibraryTakeUnderManagementRequest,
} from "@agent-canvas/shared";
import { LIBRARY_ROUTES } from "@agent-canvas/shared/api-routes";

import { routeRequest } from "./client-request";

export function loadLibrary() {
  return routeRequest(LIBRARY_ROUTES.library);
}

export function takeLibraryUnderManagement(request: LibraryTakeUnderManagementRequest = {}) {
  return routeRequest(LIBRARY_ROUTES.takeLibraryUnderManagement, { body: request });
}

export function syncLibrarySkill(skillId: string, request: LibrarySkillSyncRequest = {}) {
  return routeRequest(LIBRARY_ROUTES.syncLibrarySkill, { params: { skillId }, body: request });
}

export function importLibrarySkill(skillId: string, request: LibrarySkillImportRequest) {
  return routeRequest(LIBRARY_ROUTES.importLibrarySkill, { params: { skillId }, body: request });
}

export function previewLibrarySetup(request: LibrarySetupRequest) {
  return routeRequest(LIBRARY_ROUTES.previewLibraryComposition, { body: request });
}

export function saveLibrarySetup(request: LibrarySetupRequest) {
  return routeRequest(LIBRARY_ROUTES.createLibrarySetup, { body: request });
}

export function applyLibrarySetup(id: string, request: LibrarySetupApplyRequest = {}) {
  return routeRequest(LIBRARY_ROUTES.applyLibrarySetup, { params: { setupId: id }, body: request });
}

export function createLibraryPreset(request: LibraryPresetRequest) {
  return routeRequest(LIBRARY_ROUTES.createLibraryPreset, { body: request });
}

export function updateLibraryPreset(id: string, request: LibraryPresetRequest) {
  return routeRequest(LIBRARY_ROUTES.updateLibraryPreset, {
    params: { presetId: id },
    body: request,
  });
}

export function deleteLibraryPreset(id: string) {
  return routeRequest(LIBRARY_ROUTES.deleteLibraryPreset, { params: { presetId: id } });
}

export function translateLibrarySkill(skillId: string, request: LibrarySkillTranslateRequest) {
  return routeRequest(LIBRARY_ROUTES.translateLibrarySkill, { params: { skillId }, body: request });
}

export function syncLibraryMcp(mcpId: string, request: LibraryMcpSyncRequest = {}) {
  return routeRequest(LIBRARY_ROUTES.syncLibraryMcp, { params: { mcpId }, body: request });
}

export function scanLibraryMcps() {
  return routeRequest(LIBRARY_ROUTES.scanLibraryMcps);
}

export function createLibraryMcpDefinition(request: LibraryMcpDefinitionRequest) {
  return routeRequest(LIBRARY_ROUTES.createLibraryMcpDefinition, { body: request });
}

export function restartLibraryMcp(mcpId: string) {
  return routeRequest(LIBRARY_ROUTES.restartLibraryMcp, { params: { mcpId } });
}

export function updateLibraryMcpDefinition(
  definitionId: string,
  request: LibraryMcpDefinitionUpdateRequest,
) {
  return routeRequest(LIBRARY_ROUTES.updateLibraryMcpDefinition, {
    params: { definitionId },
    body: request,
  });
}

export function forgetLibraryMcpDefinition(
  definitionId: string,
  request: LibraryMcpForgetRequest = {},
) {
  return routeRequest(LIBRARY_ROUTES.forgetLibraryMcpDefinition, {
    params: { definitionId },
    body: request,
  });
}

export function activateLibraryMcp(definitionId: string, request: LibraryMcpActivationRequest) {
  return routeRequest(LIBRARY_ROUTES.activateLibraryMcp, {
    params: { definitionId },
    body: request,
  });
}

export function yankLibraryMcpActivation(
  activationId: string,
  request: LibraryMcpYankRequest = {},
) {
  return routeRequest(LIBRARY_ROUTES.yankLibraryMcpActivation, {
    params: { activationId },
    body: request,
  });
}

export function toggleLibraryMcpActivation(
  activationId: string,
  request: LibraryMcpToggleRequest,
) {
  return routeRequest(LIBRARY_ROUTES.toggleLibraryMcpActivation, {
    params: { activationId },
    body: request,
  });
}

export function promoteLibrarySkillTranslation(translationId: string) {
  return routeRequest(LIBRARY_ROUTES.promoteLibrarySkillTranslation, {
    params: { translationId },
  });
}

export function syncLibrarySkillTranslationLink(
  linkId: string,
  request: LibrarySkillTranslationLinkSyncRequest = {},
) {
  return routeRequest(LIBRARY_ROUTES.syncLibrarySkillTranslationLink, {
    params: { linkId },
    body: request,
  });
}
