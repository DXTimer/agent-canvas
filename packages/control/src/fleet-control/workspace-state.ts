import { libraryTabFromParam } from "./library-tabs";
import { controlRouteState, controlRouteUrl, type ControlRouteState } from "../browser-origin";
import type { State } from "./types";

const routeKey = "agent-canvas.workspaceRoute.v1";
const preferencesKey = "agent-canvas.workspacePreferences.v1";
const stringKeys = [
  "query",
  "sessionHostFilter",
  "projectTab",
  "insightsAdapter",
  "insightsModel",
  "insightsHostId",
  "insightsStatus",
  "insightsWindow",
] as const;

export function initialWorkspaceRoute(href: string): ControlRouteState {
  const url = new URL(href);
  // Explicit bookmarks and authorization handoffs always win over restoration.
  if (url.search || url.hash) return controlRouteState(href);
  try {
    const saved = localStorage.getItem(routeKey);
    if (saved) return controlRouteState(controlRouteUrl(href, JSON.parse(saved)));
  } catch {
    /* Corrupt or unavailable local storage never prevents startup. */
  }
  return controlRouteState(href);
}

export function routeForState(state: State): ControlRouteState {
  return {
    view: state.view,
    sessionId: state.selectedId || undefined,
    projectId: state.selectedProject || undefined,
    canvasId: state.selectedCanvasId || undefined,
    settings: state.settingsSection ?? undefined,
    workflowRunId: state.workflowRunId || undefined,
    procedureRunId: state.procedureRunId || undefined,
    workflowSection: state.workflowSection,
    workflowId: state.workflowId || undefined,
    workflowExtractionId: state.workflowExtractionId || undefined,
    workflowTab: state.workflowTab,
    ...(state.view === "sources" && state.sourceId ? { sourceId: state.sourceId } : {}),
    ...(state.view === "library" && libraryTabFromParam(state.libTab)
      ? {
          libraryTab: libraryTabFromParam(state.libTab),
          ...(state.libDetail ? { libraryItem: state.libDetail } : {}),
        }
      : {}),
  };
}

export function restoreWorkspacePreferences(): Partial<State> {
  try {
    const value = JSON.parse(localStorage.getItem(preferencesKey) ?? "{}");
    const restored: Record<string, unknown> = {};
    for (const key of stringKeys)
      if (typeof value[key] === "string" && value[key].length <= 512) restored[key] = value[key];
    const choices: Record<string, readonly string[]> = {
      projectTab: ["overview", "secrets"],
      insightsWindow: ["all", "24h", "7d", "30d"],
      insightsStatus: [
        "all",
        "created",
        "queued",
        "starting",
        "running",
        "needs_attention",
        "finished",
        "failed",
        "stopping",
        "stopped",
        "archived",
      ],
    };
    for (const [key, allowed] of Object.entries(choices))
      if (!allowed.includes(String(restored[key]))) delete restored[key];
    if (typeof value.sessionSidepanelCollapsed === "boolean")
      restored.sessionSidepanelCollapsed = value.sessionSidepanelCollapsed;
    return restored as Partial<State>;
  } catch {
    return {};
  }
}

let lastRoute = "";
let lastPreferences = "";

export function saveWorkspaceState(state: State) {
  try {
    const route = JSON.stringify(routeForState(state));
    const preferences = JSON.stringify({
      ...Object.fromEntries(stringKeys.map((key) => [key, state[key]])),
      sessionSidepanelCollapsed: state.sessionSidepanelCollapsed,
    });
    if (route !== lastRoute) {
      localStorage.setItem(routeKey, route);
      lastRoute = route;
    }
    if (preferences !== lastPreferences) {
      localStorage.setItem(preferencesKey, preferences);
      lastPreferences = preferences;
    }
  } catch {
    /* Storage quota/private browsing must not break navigation. */
  }
}
