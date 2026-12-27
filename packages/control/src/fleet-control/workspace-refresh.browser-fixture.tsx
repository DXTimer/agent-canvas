import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { FleetControl } from "../fleet-control";
import { fleetStore } from "../data/store";
import { initialWorkspaceRoute } from "./workspace-state";

// Isolate backend work: this fixture exercises the production constructor and
// navigation lifecycles, and makes no claim about provider/harness operation.
fleetStore.snapshot = {
  ...fleetStore.snapshot,
  sessions: ["first", "second"].map((id) => ({
    id,
    hostId: "local",
    contextId: "context",
    runtimeAdapter: "codex-cli" as const,
    status: "stopped" as const,
    title: id,
    prompt: "",
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-01T00:00:00Z",
  })),
};
fleetStore.loaded = true;
const initialSessionIds: string[] = [];
fleetStore.loadInitial = async (id = "") => {
  initialSessionIds.push(id);
};
fleetStore.seedRuntimeEvents = async () => {};
fleetStore.connect = () => {};

class WorkspaceProbe extends FleetControl {
  ensureLibraryLoaded = async () => {};
  render() {
    return <></>;
  }
}

// Fast Refresh can remount a class using its existing parent's original props.
// Keep these startup values fixed even as the live URL and selection change.
const startupRoute = initialWorkspaceRoute(window.location.href);
const browserMode = new URL(window.location.href).searchParams.has("browserMode");
let probe: WorkspaceProbe | null = null;
function Workspace() {
  const [generation, setGeneration] = useState(0);
  Object.assign(window, {
    workspaceRefresh: () => setGeneration((value) => value + 1),
    workspaceProbe: () => probe,
    workspaceInitialSessionIds: initialSessionIds,
  });
  return (
    <WorkspaceProbe
      key={generation}
      ref={(value) => {
        probe = value;
      }}
      browserMode={browserMode}
      restoreWorkspaceRoute
      startView={startupRoute.view}
      startSessionId={startupRoute.sessionId}
      startProjectId={startupRoute.projectId}
      startWorkflowId={startupRoute.workflowId}
      startWorkflowTab={startupRoute.workflowTab}
    />
  );
}

createRoot(document.getElementById("root")!).render(<Workspace />);
