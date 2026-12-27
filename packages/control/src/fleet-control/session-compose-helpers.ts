import { RUNTIME_ADAPTERS } from "@agent-canvas/shared";
import type { FilesystemContextRecord, HostRecord, RuntimeAdapter } from "@agent-canvas/shared";
import type { Machine, Project, State } from "./types";

export { deriveSessionTitle } from "./session-title";
export { composedCanvasState, startSessionRequestFromCompose } from "./session-compose-requests";

export function runtimeAdapterForTool(tool: string): RuntimeAdapter | undefined {
  if (tool === "claude") return "claude-code";
  if (tool === "codex") return "codex-cli";
  return RUNTIME_ADAPTERS.find((kind) => kind === tool);
}

export function canSetupProjectOnMachine(machine: Machine) {
  return (machine.status === "live" || machine.status === "flaky") && !machine.readOnly;
}

function selectedMachinesForHost(machines: Machine[], host: State["cHost"]) {
  return machines.filter((machine) => machine.id === host || machine.name === host);
}

export function projectsAvailableOnMachine(
  projects: Project[],
  machines: Machine[],
  selectedHost: State["cHost"],
) {
  const machine = selectedMachinesForHost(machines, selectedHost)[0];
  if (!machine) return [];
  return projects.filter((project) =>
    project.deps.some((deployment) => deployment.machineId === machine.id),
  );
}

export function machineCandidatesForTool(machines: Machine[], host: State["cHost"], tool: string) {
  const runnableStatuses = new Set(["live", "flaky"]);
  return selectedMachinesForHost(machines, host).filter(
    (machine) =>
      runnableStatuses.has(machine.status) &&
      !machine.readOnly &&
      machine.tools.includes(tool) &&
      machine.allowedTools.includes(tool),
  );
}

export function toolAvailabilityForMachines({
  tool,
  machines,
  selectedHost,
  loaded,
}: {
  tool: string;
  machines: Machine[];
  selectedHost: State["cHost"];
  loaded: boolean;
}) {
  if (!runtimeAdapterForTool(tool)) return { runnable: false, meta: "not wired" };
  if (!loaded) return { runnable: false, meta: "loading" };

  if (!machines.length) return { runnable: false, meta: "no hosts" };

  const selected = selectedMachinesForHost(machines, selectedHost);
  if (!selected.length) {
    return { runnable: false, meta: selectedHost ? "host unavailable" : "select a machine" };
  }
  if (
    selected.some(
      (machine) =>
        !machine.readOnly &&
        machine.tools.includes(tool) &&
        machine.allowedTools.includes(tool) &&
        machine.status !== "offline" &&
        machine.status !== "new",
    )
  ) {
    return { runnable: true, meta: "" };
  }
  if (selected.some((machine) => machine.readOnly)) {
    return { runnable: false, meta: "read-only" };
  }
  return {
    runnable: false,
    meta: "not on host",
  };
}

export function selectedProjectForCompose(projects: Project[], selectedProject: string) {
  if (!selectedProject) return undefined;
  return projects.find(
    (project) => project.id === selectedProject || project.name === selectedProject,
  );
}

export function selectedContextIdForCompose({
  contexts,
  selectedContextId,
  selectedProjectName,
  selectedProject,
  hostId,
}: {
  contexts: FilesystemContextRecord[];
  selectedContextId: string;
  selectedProjectName: string;
  selectedProject: Project | undefined;
  hostId?: string;
}) {
  if (!contexts.length) return undefined;
  if (
    selectedContextId &&
    contexts.some((context) => {
      if (context.id !== selectedContextId || (hostId && context.hostId !== hostId)) return false;
      return (
        !selectedProject ||
        selectedProject.deps.some(
          (deployment) =>
            deployment.contextId === selectedContextId &&
            (!hostId || deployment.machineId === hostId),
        )
      );
    })
  ) {
    return selectedContextId;
  }
  if (selectedProject) {
    const deployments = hostId
      ? selectedProject.deps.filter((deployment) => deployment.machineId === hostId)
      : selectedProject.deps;
    const candidates = deployments
      .map((deployment) => ({
        deployment,
        context: contexts.find((context) => context.id === deployment.contextId),
      }))
      .filter(({ context }) => context && (!hostId || context.hostId === hostId));
    const preferred =
      candidates.find(({ context }) => context?.type === "repo_main") ??
      candidates.find(({ deployment }) => deployment.wtProvisioned === true) ??
      candidates[0];
    return preferred?.deployment.contextId;
  }
  const hostContexts = hostId ? contexts.filter((context) => context.hostId === hostId) : contexts;
  const selected = hostContexts.find(
    (context) =>
      context.label === selectedProjectName ||
      context.repo?.root?.endsWith(`/${selectedProjectName}`) ||
      context.path.endsWith(`/${selectedProjectName}`),
  );
  if (selected) return selected.id;
  const preferred =
    hostContexts.find((context) => context.type === "repo_main") ??
    hostContexts.find((context) => context.type === "repo_worktree") ??
    hostContexts.find((context) => context.repo?.root) ??
    hostContexts[0];
  // An explicit host is a hard routing boundary. Falling back to a context on
  // another host can silently launch the right project in the wrong checkout.
  return preferred?.id;
}

export function selectedHostIdForCompose({
  hosts,
  machines,
  selectedHost,
  tool,
}: {
  hosts: HostRecord[];
  machines: Machine[];
  selectedHost: State["cHost"];
  tool: string;
}) {
  if (!hosts.length) return undefined;
  const candidateId = machineCandidatesForTool(machines, selectedHost, tool)[0]?.id;
  if (!candidateId) return undefined;
  return hosts.find((host) => host.id === candidateId)?.id;
}

export function selectedSessionHostId(hosts: HostRecord[], selectedHost: State["cHost"]) {
  if (!selectedHost) return undefined;
  return hosts.find((host) => host.id === selectedHost || host.name === selectedHost)?.id;
}
