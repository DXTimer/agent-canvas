import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  initialWorkspaceRoute,
  restoreWorkspacePreferences,
  saveWorkspaceState,
} from "./workspace-state";
import { createInitialFleetState } from "./initial-state";

const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
let storage: Map<string, string>;
beforeEach(() => {
  storage = new Map();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
  });
});
afterEach(() => {
  if (original) Object.defineProperty(globalThis, "localStorage", original);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

describe("workspace restoration", () => {
  test("restores workspace selection but explicit links take precedence", () => {
    const state = createInitialFleetState("canvas");
    state.selectedCanvasId = "saved-canvas";
    state.selectedProject = "saved-project";
    state.settingsSection = "voice";
    state.query = "unsent search";
    saveWorkspaceState(state);
    expect(initialWorkspaceRoute("http://localhost:4127/")).toMatchObject({
      view: "canvas",
      canvasId: "saved-canvas",
      projectId: "saved-project",
      settings: "voice",
    });
    expect(initialWorkspaceRoute("http://localhost:4127/?view=sessions&sessionId=linked")).toEqual({
      view: "sessions",
      sessionId: "linked",
    });
    expect(restoreWorkspacePreferences().query).toBe("unsent search");
  });
  test("corrupt storage cannot prevent launch or inject state fields", () => {
    storage.set("agent-canvas.workspaceRoute.v1", "invalid-json");
    storage.set(
      "agent-canvas.workspacePreferences.v1",
      JSON.stringify({
        query: "safe",
        settingsOpen: true,
        insightsWindow: "invalid",
        projectTab: "invalid",
      }),
    );
    expect(initialWorkspaceRoute("http://localhost:4127/")).toEqual({ view: "root" });
    expect(restoreWorkspacePreferences()).toEqual({ query: "safe" });
  });
});
