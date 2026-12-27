/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  harnessMeta,
  sourceMeta,
  type Harness,
  type LibMachine,
  type Mcp,
  type NodeState,
} from "../data/library";
import {
  providerInstanceForLibraryHandoff,
  withLibraryOverlayItem,
} from "./library-session-handoff";
import {
  harnessLabel,
  libraryVersionLabel,
  mcpTransportLabel,
  placementStatusLabel,
} from "./library-labels";

type LibraryMcpDetailModelOptions = {
  controller: any;
  selectedMcpId: string | null;
  selectedDeployProjectId: string | null;
  mcps: Mcp[];
  projects: any[];
  nodeIds: string[];
  machinesById: Record<string, LibMachine>;
  nodeCount: number;
  cover: (nodes: Record<string, NodeState>) => { inst: number; drift: number };
  chip: (harness: Harness, options?: { stale?: boolean }) => any;
  hostName?: (hostId: string) => string;
};

export function buildLibraryMcpDetailModel({
  controller,
  selectedMcpId,
  selectedDeployProjectId,
  mcps,
  projects,
  nodeIds,
  machinesById,
  nodeCount,
  cover,
  chip,
  hostName = (hostId) => hostId,
}: LibraryMcpDetailModelOptions) {
  const mcp = mcps.find((candidate: Mcp) => candidate.id === selectedMcpId);
  if (!mcp) {
    return null;
  }

  const deployProjects = projects.flatMap((project: any) =>
    project.deps.map((deployment: any) => ({
      id: `${project.id}:${deployment.contextId}:${deployment.path}`,
      label: `${project.name} · ${hostName(deployment.machineId) || deployment.machine}`,
      path: deployment.path,
    })),
  );
  const requestedDeployProjectId = selectedDeployProjectId || deployProjects[0]?.id || "";
  const selectedDeployProject =
    deployProjects.find((project: any) => project.id === requestedDeployProjectId) ??
    deployProjects[0];
  const resolvedDeployProjectId = selectedDeployProject?.id ?? "";
  const coverage = cover(mcp.nodes);
  const requirements = mcp.definition.secretRequirements ?? [];
  const requirementKeyCounts = new Map<string, number>();
  for (const requirement of requirements) {
    requirementKeyCounts.set(requirement.key, (requirementKeyCounts.get(requirement.key) ?? 0) + 1);
  }
  const requirementLabels = new Map(
    requirements.map((requirement) => [
      requirement.id,
      (requirementKeyCounts.get(requirement.key) ?? 0) > 1
        ? `${requirement.key} (${requirement.id.startsWith("header:") ? "header" : "environment"})`
        : requirement.key,
    ]),
  );
  const sessionVariant = mcp.variants?.[0];
  const sessionProject = sessionVariant
    ? projects.find((project: any) =>
        project.deps.some(
          (deployment: any) =>
            deployment.machineId === sessionVariant.hostId &&
            sessionVariant.path?.startsWith(deployment.path),
        ),
      )
    : undefined;
  const sessionDeployment = sessionProject?.deps.find(
    (deployment: any) =>
      deployment.machineId === sessionVariant?.hostId &&
      sessionVariant?.path?.startsWith(deployment.path),
  );
  const nodeRows = nodeIds.map((nodeId: string) => {
    const cell = mcp.nodes[nodeId] || { state: "missing" };
    const value = cell.state;
    const machine = machinesById[nodeId];
    let label = "Not installed";
    let labelColor = "#6f6f78";
    let info = "";
    let actLabel: string | null = "Install";
    let act: (() => void) | null = () => controller.installMcpNode(mcp.id, nodeId);
    let nameColor = "#cfcfd6";
    if (value === "synced") {
      const readiness = mcp.readiness?.[nodeId];
      label = readiness?.state === "missing_secrets" ? "Needs secrets" : "Up to date";
      labelColor = readiness?.state === "missing_secrets" ? "#e8c06a" : "#7ee29a";
      info =
        readiness?.state === "missing_secrets"
          ? `${readiness.missing.length} secret${readiness.missing.length === 1 ? "" : "s"} not set on this host`
          : "";
      actLabel = null;
      act = null;
    } else if (value === "drift") {
      label = "Out of date";
      labelColor = "#e8c06a";
      info = "This host has a different copy";
      actLabel = "Update";
    } else if (machine?.status === "offline") {
      label = "Offline";
      info = "";
      actLabel = null;
      act = null;
      nameColor = "#8b8b95";
    } else if (machine?.status === "new") {
      label = "Not set up yet";
      info = "";
      actLabel = null;
      act = null;
      nameColor = "#8b8b95";
    }
    return {
      id: nodeId,
      name: hostName(nodeId),
      state: value,
      warn: value === "drift" || label === "Needs secrets",
      nameColor,
      label,
      labelColor,
      info,
      hasAction: !!act,
      actLabel,
      act,
    };
  });

  return {
    kind: "mcp",
    id: mcp.id,
    definition: mcp.definition,
    onReferencesSaved: (library: import("@agent-canvas/shared").LibrarySnapshotResponse) =>
      controller.applyLibrarySnapshot(library),
    name: mcp.name,
    desc: mcp.desc,
    version: libraryVersionLabel(mcp.version),
    transport: mcpTransportLabel(mcp.transport),
    status: mcp.status,
    statusText:
      mcp.status === "registry_only"
        ? "Not installed anywhere yet"
        : mcp.status === "disabled"
          ? "Turned off"
          : mcp.status === "yanked"
            ? "Removed"
            : mcp.status === "invalid"
              ? "Broken definition"
              : "Installed",
    sourceLabel: mcp.repo || sourceMeta[mcp.source as keyof typeof sourceMeta].label,
    harnessChips: mcp.harnesses.map((harness: Harness) => chip(harness)),
    envList: mcp.env,
    hasEnv: mcp.env.length > 0,
    hasSecretRequirements: requirements.length > 0,
    bindingRows: nodeIds.map((hostId) => {
      const name = hostName(hostId);
      const readiness = mcp.readiness?.[hostId] ?? {
        state: "missing_secrets" as const,
        missing: requirements.map((requirement) => requirement.id),
      };
      return {
        hostId,
        name,
        state: readiness.state,
        missing: readiness.missing.map((slotId) => ({
          slotId,
          label: requirementLabels.get(slotId) ?? slotId,
        })),
      };
    }),
    needsRestart: mcp.needsRestart,
    runningText:
      mcp.runningIn > 0
        ? `In ${mcp.runningIn} running session${mcp.runningIn === 1 ? "" : "s"}`
        : "Not in use",
    back: () => controller.closeLibDetail(),
    onEdit: () => controller.openEditMcp(mcp.id),
    onRestart: () => controller.restartMcp(mcp.id),
    onUseInSession: () => {
      const targetTool = sessionVariant?.harness === "claude" ? "claude" : "codex";
      controller.setState({
        view: "sessions",
        detailMode: "compose",
        cHost: sessionVariant?.hostId ?? controller.state.cHost,
        cTool: targetTool,
        cProviderInstanceId: providerInstanceForLibraryHandoff({
          instances: controller.store.snapshot.providerInstances ?? [],
          currentInstanceId: controller.state.cProviderInstanceId,
          targetTool,
        }),
        cProject: sessionProject?.id ?? "",
        cContextId: sessionDeployment?.contextId ?? "",
        cPrompt: `Use the ${mcp.name} MCP server to `,
        cLibraryOverlay: withLibraryOverlayItem(controller.state.cLibraryOverlay, {
          kind: "mcp",
          assetId: mcp.id,
        }),
      });
    },
    onAddToBundle: () => controller.openAddToBundle({ kind: "mcp", assetId: mcp.id }),
    onAddToProject: () =>
      controller.setState({ mcpProjectDialogOpen: true, mcpProjectHarness: "claude" }),
    onRemove: () => {
      controller.openEditMcp(mcp.id);
      controller.setState({ mcpDeleteConfirm: true });
    },
    onDeployClaudeGlobal: () => controller.activateMcp(mcp.id, "claude", "global"),
    onDeployCodexGlobal: () => controller.activateMcp(mcp.id, "codex", "global"),
    deployProjects,
    hasDeployProjects: deployProjects.length > 0,
    selectedDeployProjectId: resolvedDeployProjectId,
    selectedDeployProjectLabel: selectedDeployProject?.label ?? "No project deployments",
    onDeployProjectChange: (event: any) =>
      controller.setState({ mcpDeployProjectId: event.target.value }),
    onDeployProjectValue: (value: string) => controller.setState({ mcpDeployProjectId: value }),
    onDeployClaudeProject: () => {
      if (!selectedDeployProject) return;
      void controller.activateMcp(mcp.id, "claude", "project", selectedDeployProject.path);
    },
    onDeployCodexProject: () => {
      if (!selectedDeployProject) return;
      void controller.activateMcp(mcp.id, "codex", "project", selectedDeployProject.path);
    },
    coverNote:
      `On ${coverage.inst} of ${nodeCount} host${nodeCount === 1 ? "" : "s"}` +
      (coverage.drift ? ` · ${coverage.drift} out of date` : ""),
    onSyncAll: () => controller.syncMcp(mcp.id),
    syncLabel: "Copy to all hosts",
    nodeRows,
    variants: (mcp.variants ?? []).map((variant: any) => ({
      id: variant.id,
      harness: harnessMeta[variant.harness as keyof typeof harnessMeta]?.name ?? variant.harness,
      path: variant.path,
      scope: variant.scope,
      transport: variant.transport,
      command: variant.command || "",
      url: variant.url || "",
      argsText: variant.args.length ? variant.args.join(" ") : "",
      envText: variant.env.length ? variant.env.join(", ") : "no env",
      version: variant.version,
    })),
    hasVariants: (mcp.variants ?? []).length > 0,
    activations: (mcp.activations ?? []).map((activation: any) => ({
      id: activation.id,
      harness:
        harnessMeta[activation.harness as keyof typeof harnessMeta]?.name ?? activation.harness,
      scope: activation.scope,
      whereText:
        activation.scope === "global"
          ? `${harnessLabel(activation.harness)}, everywhere`
          : `${harnessLabel(activation.harness)}, in ${
              projects.find((project: any) =>
                project.deps.some((deployment: any) => activation.path.startsWith(deployment.path)),
              )?.name ?? "a project"
            }`,
      path: activation.path,
      status: activation.status,
      statusLabel: placementStatusLabel(activation.status),
      enabled: activation.enabled,
      statusColor:
        activation.status === "active"
          ? "#7ee29a"
          : activation.status === "disabled"
            ? "#e8c06a"
            : activation.status === "yanked"
              ? "#7a7a83"
              : "#f0a2a2",
      transport: activation.transport,
      command: activation.command || "",
      url: activation.url || "",
      envText: activation.env.length ? activation.env.join(", ") : "no env",
      version: "",
      onYank: () => controller.yankMcpActivation(activation.id),
      onToggle: () => controller.toggleMcpActivation(activation.id, !activation.enabled),
    })),
    hasActivations: (mcp.activations ?? []).length > 0,
  };
}
