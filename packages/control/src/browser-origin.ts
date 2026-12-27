import { workflowTabFromParam, type WorkflowTab } from "./fleet-control/workflow-tabs";
import { libraryTabFromParam, type LibraryTab } from "./fleet-control/library-tabs";
import {
  settingsSectionFromParam,
  type SettingsSectionId,
} from "./fleet-control/settings-sections";
import { isDesktop } from "./platform";

const loopbackIpHosts = new Set(["127.0.0.1", "[::1]"]);
const controlViews = new Set([
  "root",
  "sessions",
  "workflows",
  "automations",
  "projects",
  "fleet",
  "canvas",
  "sources",
  "library",
  "insights",
] as const);

export type ControlView =
  | "root"
  | "sessions"
  | "workflows"
  | "automations"
  | "projects"
  | "fleet"
  | "canvas"
  | "sources"
  | "library"
  | "insights";

export type ControlRouteState = {
  view: ControlView;
  sessionId?: string;
  projectId?: string;
  canvasId?: string;
  settings?: SettingsSectionId;
  /** Selected authored workflow run. */
  workflowRunId?: string;
  /** Selected PR-readiness procedure run, independent of authored workflow runs. */
  procedureRunId?: string;
  workflowSection?: "procedures";
  /** Selected standalone workflow draft in the Workflows editor. */
  workflowId?: string;
  /** Selected durable extraction job in the Workflows extraction surface. */
  workflowExtractionId?: string;
  /** The open tab of a workflow's page. */
  workflowTab?: WorkflowTab;
  /** The source open in Sources. */
  sourceId?: string;
  /** The open Library tab, and the item open on it. */
  libraryTab?: LibraryTab;
  libraryItem?: string;
};

/**
 * WebAuthn rejects IP-address relying-party IDs. Keep the control plane local,
 * but canonicalize its loopback browser origin to the valid `localhost` RP ID.
 */
export function canonicalWebAuthnControlUrl(value: string): string | undefined {
  const url = new URL(value);
  if (!loopbackIpHosts.has(url.hostname)) return undefined;
  url.hostname = "localhost";
  return url.toString();
}

export function browserWebAuthnAvailable(value: unknown): boolean {
  return typeof value === "function";
}

export async function browserPlatformAuthenticatorAvailable(value: unknown): Promise<boolean> {
  if (isDesktop()) return false;
  if (!browserWebAuthnAvailable(value)) return false;
  const probe = (value as { isUserVerifyingPlatformAuthenticatorAvailable?: unknown })
    .isUserVerifyingPlatformAuthenticatorAvailable;
  if (typeof probe !== "function") return false;
  try {
    return (await probe.call(value)) === true;
  } catch {
    return false;
  }
}

/**
 * A browser handoff may select a top-level view without giving arbitrary URL
 * input control over application state.
 */
export function controlStartView(value: string): ControlView | undefined {
  const url = new URL(value);
  const view = url.searchParams.get("view");
  // Retired Work bookmarks: preserve procedure inspection, otherwise open Sessions.
  if (view === "work")
    return singleBoundedParam(url, "workflowRunId") || singleBoundedParam(url, "procedureRunId")
      ? "workflows"
      : "sessions";
  return view && controlViews.has(view as ControlView) ? (view as ControlView) : undefined;
}

function singleBoundedParam(url: URL, name: string): string {
  const values = url.searchParams.getAll(name);
  const value = values.length === 1 ? values[0].trim() : "";
  return value && value.length <= 256 ? value : "";
}

/**
 * Connections and credential storage moved from Sources into Settings, but
 * approval handoffs (and old links) still arrive as `?view=sources&…`: the
 * desktop app only opens that exact shape. Route each to its Settings section.
 */
function handoffSettings(url: URL): SettingsSectionId | undefined {
  if (url.searchParams.has("authorizationRequestId")) return "connections";
  if (
    url.searchParams.has("credentialBackendSetupRequestId") ||
    url.searchParams.has("secretAccessRequestId")
  )
    return "credentials";
  if (url.searchParams.get("sourceTab") === "connections") return "connections";
  return undefined;
}

export function controlRouteState(value: string): ControlRouteState {
  const url = new URL(value);
  const sessionId = singleBoundedParam(url, "sessionId");
  const legacyWork = url.searchParams.get("view") === "work";
  const runId = singleBoundedParam(url, "workflowRunId");
  const workflowRunId = legacyWork ? "" : runId;
  const procedureRunId = singleBoundedParam(url, "procedureRunId") || (legacyWork ? runId : "");
  const workflowId = singleBoundedParam(url, "workflowId");
  const workflowExtractionId = singleBoundedParam(url, "workflowExtractionId");
  return {
    // Root is home: a link with no view opens it, unless it names a session.
    view: controlStartView(value) ?? (sessionId ? "sessions" : "root"),
    ...(singleBoundedParam(url, "projectId")
      ? { projectId: singleBoundedParam(url, "projectId") }
      : {}),
    ...(singleBoundedParam(url, "canvasId")
      ? { canvasId: singleBoundedParam(url, "canvasId") }
      : {}),
    ...((settingsSectionFromParam(singleBoundedParam(url, "settings")) ?? handoffSettings(url))
      ? {
          settings:
            settingsSectionFromParam(singleBoundedParam(url, "settings")) ?? handoffSettings(url),
        }
      : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(workflowRunId ? { workflowRunId } : {}),
    ...(procedureRunId ? { procedureRunId } : {}),
    ...(procedureRunId || singleBoundedParam(url, "workflowSection") === "procedures"
      ? { workflowSection: "procedures" as const }
      : {}),
    ...(workflowId ? { workflowId } : {}),
    ...(workflowTabFromParam(singleBoundedParam(url, "workflowTab"))
      ? { workflowTab: workflowTabFromParam(singleBoundedParam(url, "workflowTab")) }
      : {}),
    ...(workflowExtractionId ? { workflowExtractionId } : {}),
    ...(singleBoundedParam(url, "sourceId")
      ? { sourceId: singleBoundedParam(url, "sourceId") }
      : {}),
    ...(libraryTabFromParam(singleBoundedParam(url, "libraryTab"))
      ? { libraryTab: libraryTabFromParam(singleBoundedParam(url, "libraryTab")) }
      : {}),
    ...(singleBoundedParam(url, "libraryItem")
      ? { libraryItem: singleBoundedParam(url, "libraryItem") }
      : {}),
  };
}

/**
 * Keep the control route shareable without taking ownership of unrelated URL
 * state. tldraw is the only canvas surface; remove historical `canvas` query
 * parameters while preserving unrelated handoff state.
 */
export function controlRouteUrl(value: string, route: ControlRouteState): string {
  const url = new URL(value);
  url.searchParams.set("view", route.view);
  for (const key of ["projectId", "canvasId"] as const) {
    if (route[key]) url.searchParams.set(key, route[key]);
    else url.searchParams.delete(key);
  }
  if (route.settings) url.searchParams.set("settings", route.settings);
  else url.searchParams.delete("settings");
  if (route.sessionId) url.searchParams.set("sessionId", route.sessionId);
  else url.searchParams.delete("sessionId");
  if (route.workflowRunId) url.searchParams.set("workflowRunId", route.workflowRunId);
  else url.searchParams.delete("workflowRunId");
  if (route.procedureRunId) url.searchParams.set("procedureRunId", route.procedureRunId);
  else url.searchParams.delete("procedureRunId");
  if (route.workflowSection) url.searchParams.set("workflowSection", route.workflowSection);
  else url.searchParams.delete("workflowSection");
  if (route.workflowId) url.searchParams.set("workflowId", route.workflowId);
  else url.searchParams.delete("workflowId");
  if (route.workflowExtractionId)
    url.searchParams.set("workflowExtractionId", route.workflowExtractionId);
  else url.searchParams.delete("workflowExtractionId");
  if (route.workflowTab) url.searchParams.set("workflowTab", route.workflowTab);
  else url.searchParams.delete("workflowTab");
  for (const key of ["sourceId", "libraryTab", "libraryItem"] as const) {
    if (route[key]) url.searchParams.set(key, route[key]);
    else url.searchParams.delete(key);
  }
  url.searchParams.delete("canvas");
  url.searchParams.delete("sourceTab");
  return url.toString();
}

export function controlAuthorizationRequestId(value: string): string | null | undefined {
  const values = new URL(value).searchParams.getAll("authorizationRequestId");
  if (values.length === 0) return undefined;
  if (values.length !== 1) return null;
  const id = values[0].trim();
  return id && id.length <= 256 ? id : null;
}

export function controlAuthorizationHandoffUrl(value: string, requestId: string): string {
  const url = new URL(controlSourcesHandoffUrl(value));
  url.searchParams.set("authorizationRequestId", requestId);
  return url.toString();
}

export function controlCredentialBackendSetupRequestId(value: string): string | null | undefined {
  const values = new URL(value).searchParams.getAll("credentialBackendSetupRequestId");
  if (values.length === 0) return undefined;
  if (values.length !== 1) return null;
  const id = values[0].trim();
  return id && id.length <= 256 ? id : null;
}

export function controlCredentialBackendHandoffUrl(value: string, requestId: string): string {
  const url = new URL(controlSourcesHandoffUrl(value));
  url.searchParams.set("credentialBackendSetupRequestId", requestId);
  return url.toString();
}

/** A handoff that opens a Settings section (connections or credential storage) in the browser. */
export function controlSettingsHandoffUrl(
  value: string,
  section: "connections" | "credentials",
): string {
  const url = new URL(controlSourcesHandoffUrl(value));
  url.searchParams.set("settings", section);
  return url.toString();
}

export function controlSourcesHandoffUrl(value: string): string {
  const url = new URL(value);
  url.pathname = "/";
  url.search = "";
  url.searchParams.set("view", "sources");
  url.hash = "";
  return url.toString();
}
