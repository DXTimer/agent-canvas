import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  FleetReadMeta,
  LibraryActionResponse,
  LibraryMcpActivationRequest,
  LibraryMcpDefinitionRequest,
  LibraryMcpDefinitionUpdateRequest,
  LibraryMcpForgetRequest,
  LibraryMcpSyncRequest,
  LibraryMcpToggleRequest,
  LibraryMcpYankRequest,
  LibrarySnapshotResponse,
  LibrarySkillSyncRequest,
  LibrarySkillImportRequest,
  LibraryPresetRequest,
  LibrarySetupRequest,
  LibrarySetupApplyRequest,
  LibrarySkillTranslationLinkSyncRequest,
  LibrarySkillTranslateRequest,
  LibraryTakeUnderManagementRequest,
} from "@agent-canvas/shared";
import { matchApiRoute } from "@agent-canvas/shared/api-routes";
import { LIBRARY_ROUTES } from "@agent-canvas/shared/api-routes";
import { forgetRequestBody, readRouteJson, sendJson } from "../http";
import type { McpPayload } from "./mcp-portable-payload";
import type { SkillPayload } from "./local-discovery";

type LibraryHttpRouteActions = {
  localLibrarySnapshot: () => LibrarySnapshotResponse;
  /**
   * Fleet scope only: the response carries `partial`/`failures` alongside the
   * synthetic offline machine entry. `?scope=local` — the shape paired daemons
   * of possibly different versions read — stays a bare
   * `LibrarySnapshotResponse`.
   */
  fleetLibrary: () => Promise<LibrarySnapshotResponse & FleetReadMeta>;
  syncLibrarySkill: (
    skillId: string,
    request?: LibrarySkillSyncRequest & { source?: SkillPayload },
  ) => Promise<LibraryActionResponse>;
  importLibrarySkill: (
    skillId: string,
    request: LibrarySkillImportRequest,
  ) => Promise<LibraryActionResponse>;
  previewLibrarySetup: (request: LibrarySetupRequest) => Promise<LibraryActionResponse>;
  saveLibrarySetup: (request: LibrarySetupRequest) => Promise<LibraryActionResponse>;
  applyLibrarySetup: (
    id: string,
    request?: LibrarySetupApplyRequest,
  ) => Promise<LibraryActionResponse>;
  createLibraryPreset: (request: LibraryPresetRequest) => Promise<LibraryActionResponse>;
  updateLibraryPreset: (
    id: string,
    request: LibraryPresetRequest,
  ) => Promise<LibraryActionResponse>;
  deleteLibraryPreset: (id: string) => Promise<LibraryActionResponse>;
  translateLibrarySkill: (
    skillId: string,
    request: LibrarySkillTranslateRequest,
  ) => Promise<LibraryActionResponse>;
  promoteSkillTranslation: (translationId: string) => Promise<LibraryActionResponse>;
  syncSkillTranslationLink: (
    linkId: string,
    request?: LibrarySkillTranslationLinkSyncRequest,
  ) => Promise<LibraryActionResponse>;
  syncLibraryMcp: (
    mcpId: string,
    request?: LibraryMcpSyncRequest & { source?: McpPayload },
  ) => Promise<LibraryActionResponse>;
  restartLibraryMcp: (mcpId: string) => Promise<LibraryActionResponse>;
  scanLibraryMcps: () => Promise<LibraryActionResponse>;
  createLibraryMcpDefinition: (
    request: LibraryMcpDefinitionRequest,
  ) => Promise<LibraryActionResponse>;
  activateLibraryMcp: (
    definitionId: string,
    request: LibraryMcpActivationRequest,
  ) => Promise<LibraryActionResponse>;
  updateLibraryMcpDefinition: (
    definitionId: string,
    request: LibraryMcpDefinitionUpdateRequest,
  ) => Promise<LibraryActionResponse>;
  forgetLibraryMcpDefinition: (
    definitionId: string,
    request?: LibraryMcpForgetRequest,
  ) => Promise<LibraryActionResponse>;
  toggleLibraryMcpActivation: (
    activationId: string,
    request: LibraryMcpToggleRequest,
  ) => Promise<LibraryActionResponse>;
  yankLibraryMcpActivation: (
    activationId: string,
    request?: LibraryMcpYankRequest,
  ) => Promise<LibraryActionResponse>;
  takeLibraryUnderManagement: (
    request?: LibraryTakeUnderManagementRequest,
  ) => Promise<LibraryActionResponse>;
};

export async function handleLibraryHttpRoute({
  request,
  response,
  url,
  actions,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actions: LibraryHttpRouteActions;
}) {
  if (matchApiRoute(LIBRARY_ROUTES.library, request.method ?? "", url.pathname)) {
    sendJson(
      response,
      url.searchParams.get("scope") === "local"
        ? actions.localLibrarySnapshot()
        : await actions.fleetLibrary(),
    );
    return true;
  }

  if (
    matchApiRoute(LIBRARY_ROUTES.takeLibraryUnderManagement, request.method ?? "", url.pathname)
  ) {
    const body = await readRouteJson(LIBRARY_ROUTES.takeLibraryUnderManagement, request).catch(
      () => ({}),
    );
    sendJson(response, await actions.takeLibraryUnderManagement(body));
    return true;
  }

  if (matchApiRoute(LIBRARY_ROUTES.previewLibraryComposition, request.method ?? "", url.pathname)) {
    const body = await readRouteJson(LIBRARY_ROUTES.previewLibraryComposition, request);
    sendJson(response, await actions.previewLibrarySetup(body));
    return true;
  }

  if (matchApiRoute(LIBRARY_ROUTES.createLibrarySetup, request.method ?? "", url.pathname)) {
    const body = await readRouteJson(LIBRARY_ROUTES.createLibrarySetup, request);
    sendJson(response, await actions.saveLibrarySetup(body));
    return true;
  }

  const librarySetupApplyMatch = matchApiRoute(
    LIBRARY_ROUTES.applyLibrarySetup,
    request.method ?? "",
    url.pathname,
  );
  if (librarySetupApplyMatch) {
    const body = await readRouteJson(LIBRARY_ROUTES.applyLibrarySetup, request).catch(() => ({}));
    sendJson(
      response,
      await actions.applyLibrarySetup(decodeURIComponent(librarySetupApplyMatch.setupId), body),
    );
    return true;
  }

  if (matchApiRoute(LIBRARY_ROUTES.createLibraryPreset, request.method ?? "", url.pathname)) {
    const body = await readRouteJson(LIBRARY_ROUTES.createLibraryPreset, request);
    sendJson(response, await actions.createLibraryPreset(body), 201);
    return true;
  }

  const libraryPresetUpdateMatch = matchApiRoute(
    LIBRARY_ROUTES.updateLibraryPreset,
    request.method ?? "",
    url.pathname,
  );
  if (libraryPresetUpdateMatch) {
    const body = await readRouteJson(LIBRARY_ROUTES.updateLibraryPreset, request);
    sendJson(
      response,
      await actions.updateLibraryPreset(
        decodeURIComponent(libraryPresetUpdateMatch.presetId),
        body,
      ),
    );
    return true;
  }
  const libraryPresetDeleteMatch = matchApiRoute(
    LIBRARY_ROUTES.deleteLibraryPreset,
    request.method ?? "",
    url.pathname,
  );
  if (libraryPresetDeleteMatch) {
    sendJson(
      response,
      await actions.deleteLibraryPreset(decodeURIComponent(libraryPresetDeleteMatch.presetId)),
    );
    return true;
  }

  const librarySkillSyncMatch = matchApiRoute(
    LIBRARY_ROUTES.syncLibrarySkill,
    request.method ?? "",
    url.pathname,
  );
  if (librarySkillSyncMatch) {
    const id = decodeURIComponent(librarySkillSyncMatch.skillId);
    const body = await readRouteJson(LIBRARY_ROUTES.syncLibrarySkill, request).catch(() => ({}));
    sendJson(response, await actions.syncLibrarySkill(id, body));
    return true;
  }
  const librarySkillImportMatch = matchApiRoute(
    LIBRARY_ROUTES.importLibrarySkill,
    request.method ?? "",
    url.pathname,
  );
  if (librarySkillImportMatch) {
    const id = decodeURIComponent(librarySkillImportMatch.skillId);
    const body = await readRouteJson(LIBRARY_ROUTES.importLibrarySkill, request);
    sendJson(response, await actions.importLibrarySkill(id, body));
    return true;
  }
  const librarySkillTranslateMatch = matchApiRoute(
    LIBRARY_ROUTES.translateLibrarySkill,
    request.method ?? "",
    url.pathname,
  );
  if (librarySkillTranslateMatch) {
    const id = decodeURIComponent(librarySkillTranslateMatch.skillId);
    const body = await readRouteJson(LIBRARY_ROUTES.translateLibrarySkill, request);
    sendJson(response, await actions.translateLibrarySkill(id, body));
    return true;
  }

  const librarySkillTranslationActionMatch = matchApiRoute(
    LIBRARY_ROUTES.promoteLibrarySkillTranslation,
    request.method ?? "",
    url.pathname,
  );
  if (librarySkillTranslationActionMatch) {
    sendJson(
      response,
      await actions.promoteSkillTranslation(
        decodeURIComponent(librarySkillTranslationActionMatch.translationId),
      ),
    );
    return true;
  }

  const librarySkillTranslationLinkActionMatch = matchApiRoute(
    LIBRARY_ROUTES.syncLibrarySkillTranslationLink,
    request.method ?? "",
    url.pathname,
  );
  if (librarySkillTranslationLinkActionMatch) {
    const body = await readRouteJson(LIBRARY_ROUTES.syncLibrarySkillTranslationLink, request).catch(
      () => ({}),
    );
    sendJson(
      response,
      await actions.syncSkillTranslationLink(
        decodeURIComponent(librarySkillTranslationLinkActionMatch.linkId),
        body,
      ),
    );
    return true;
  }

  const libraryMcpSyncMatch = matchApiRoute(
    LIBRARY_ROUTES.syncLibraryMcp,
    request.method ?? "",
    url.pathname,
  );
  if (libraryMcpSyncMatch) {
    const id = decodeURIComponent(libraryMcpSyncMatch.mcpId);
    const body = await readRouteJson(LIBRARY_ROUTES.syncLibraryMcp, request).catch(() => ({}));
    sendJson(response, await actions.syncLibraryMcp(id, body));
    return true;
  }
  const libraryMcpRestartMatch = matchApiRoute(
    LIBRARY_ROUTES.restartLibraryMcp,
    request.method ?? "",
    url.pathname,
  );
  if (libraryMcpRestartMatch) {
    sendJson(
      response,
      await actions.restartLibraryMcp(decodeURIComponent(libraryMcpRestartMatch.mcpId)),
    );
    return true;
  }

  if (matchApiRoute(LIBRARY_ROUTES.scanLibraryMcps, request.method ?? "", url.pathname)) {
    sendJson(response, await actions.scanLibraryMcps());
    return true;
  }

  if (
    matchApiRoute(LIBRARY_ROUTES.createLibraryMcpDefinition, request.method ?? "", url.pathname)
  ) {
    const body = await readRouteJson(LIBRARY_ROUTES.createLibraryMcpDefinition, request);
    sendJson(response, await actions.createLibraryMcpDefinition(body), 201);
    return true;
  }

  const libraryMcpDefinitionActivateMatch = matchApiRoute(
    LIBRARY_ROUTES.activateLibraryMcp,
    request.method ?? "",
    url.pathname,
  );
  if (libraryMcpDefinitionActivateMatch) {
    const body = await readRouteJson(LIBRARY_ROUTES.activateLibraryMcp, request);
    sendJson(
      response,
      await actions.activateLibraryMcp(
        decodeURIComponent(libraryMcpDefinitionActivateMatch.definitionId),
        body,
      ),
    );
    return true;
  }

  if (
    matchApiRoute(
      LIBRARY_ROUTES.libraryMcpDefinitionBindingsRetired,
      request.method ?? "",
      url.pathname,
    )
  ) {
    forgetRequestBody(request);
    sendJson(
      response,
      {
        error:
          "Direct MCP secret binding is retired. Configure credentials through Integration Setup and human authorization.",
      },
      410,
    );
    return true;
  }

  const libraryMcpDefinitionUpdateMatch = matchApiRoute(
    LIBRARY_ROUTES.updateLibraryMcpDefinition,
    request.method ?? "",
    url.pathname,
  );
  if (libraryMcpDefinitionUpdateMatch) {
    const body = await readRouteJson(LIBRARY_ROUTES.updateLibraryMcpDefinition, request);
    sendJson(
      response,
      await actions.updateLibraryMcpDefinition(
        decodeURIComponent(libraryMcpDefinitionUpdateMatch.definitionId),
        body,
      ),
    );
    return true;
  }
  const libraryMcpDefinitionForgetMatch = matchApiRoute(
    LIBRARY_ROUTES.forgetLibraryMcpDefinition,
    request.method ?? "",
    url.pathname,
  );
  if (libraryMcpDefinitionForgetMatch) {
    const body = await readRouteJson(LIBRARY_ROUTES.forgetLibraryMcpDefinition, request).catch(
      () => ({}),
    );
    sendJson(
      response,
      await actions.forgetLibraryMcpDefinition(
        decodeURIComponent(libraryMcpDefinitionForgetMatch.definitionId),
        body,
      ),
    );
    return true;
  }

  const libraryMcpActivationToggleMatch = matchApiRoute(
    LIBRARY_ROUTES.toggleLibraryMcpActivation,
    request.method ?? "",
    url.pathname,
  );
  if (libraryMcpActivationToggleMatch) {
    const id = decodeURIComponent(libraryMcpActivationToggleMatch.activationId);
    const body = await readRouteJson(LIBRARY_ROUTES.toggleLibraryMcpActivation, request);
    sendJson(response, await actions.toggleLibraryMcpActivation(id, body));
    return true;
  }
  const libraryMcpActivationYankMatch = matchApiRoute(
    LIBRARY_ROUTES.yankLibraryMcpActivation,
    request.method ?? "",
    url.pathname,
  );
  if (libraryMcpActivationYankMatch) {
    const id = decodeURIComponent(libraryMcpActivationYankMatch.activationId);
    const body = await readRouteJson(LIBRARY_ROUTES.yankLibraryMcpActivation, request).catch(
      () => ({}),
    );
    sendJson(response, await actions.yankLibraryMcpActivation(id, body));
    return true;
  }

  return false;
}
