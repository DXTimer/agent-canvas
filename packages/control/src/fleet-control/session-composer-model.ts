/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  LEGACY_SESSION_RUNTIME_MODES,
  runtimeModesForTransport,
  SESSION_RUNTIME_MODES,
  type LibraryAssetRef,
  type ProviderInstanceRecord,
  type SessionLaunchOperation,
  type SessionLaunchPhase,
} from "@agent-canvas/shared";
import type { Machine, Project, SessionComposerLaunch, State } from "./types";
import { buildComposerMenuModel } from "./composer-menu-model";
import { RUNTIME_MODE_COPY } from "./runtime-mode-copy";
import {
  providerInstanceOptionLabel,
  pickerProviderInstances,
  providerTransportLabel,
  resolveSelectedProviderInstance,
  uiToolForKind,
} from "./provider-instance-picker";
import { replaceSourceHash } from "./composer-source-model";
import {
  buildComposerBundleOptions,
  buildComposerLibraryOptions,
  composerLibraryItemLabels,
} from "./composer-library-model";
import {
  withLibraryBundle,
  withLibraryOverlayItem,
  withoutLibraryOverlayItem,
} from "./library-session-handoff";
import { projectsAvailableOnMachine, runtimeAdapterForTool } from "./session-compose-helpers";
import { retainedSessionLaunchOperationIds } from "./session-launch-composer-state";

type SessionComposerModelOptions = {
  controller: any;
  state: State;
  projects: Project[];
  machines: Machine[];
  colors: Record<string, string>;
};

export type SessionComposerLaunchRenderModel = {
  operationId: string;
  idempotencyKey: string;
  hostId: string;
  hostLabel: string;
  projectId: string;
  projectLabel: string;
  contextId?: string;
  prompt: string;
  sessionId?: string;
  phase: SessionLaunchPhase;
  message: string;
  /**
   * Daemon-side failure detail (setup stderr for a failed provision). Distinct
   * from `actionError`, which is this client's own cancel/retry failure.
   */
  error: string;
  queuePosition?: number;
  attempt: number;
  cancelable: boolean;
  retryable: boolean;
  actionPending: boolean;
  actionError: string;
  cancel: () => void;
  retry: () => void;
  open?: () => void;
};

export function buildSessionComposerModel({
  controller,
  state,
  projects,
  machines,
  colors: C,
}: SessionComposerModelOptions) {
  const providerInstances: ProviderInstanceRecord[] = (
    controller.store.snapshot.providerInstances ?? []
  ).filter((instance: ProviderInstanceRecord) => instance.hostId === controller.selectedHostId());
  const selectedProvider = resolveSelectedProviderInstance({
    instances: providerInstances,
    cTool: state.cTool,
    cProviderInstanceId: state.cProviderInstanceId,
  });
  const sourceRuntimeAdapter =
    selectedProvider.instance?.kind ?? runtimeAdapterForTool(state.cTool) ?? "codex-cli";
  const sourcesSupported =
    sourceRuntimeAdapter === "claude-code" || sourceRuntimeAdapter === "codex-cli";
  const selectProviderInstance = (instance: ProviderInstanceRecord) => {
    const uiTool = uiToolForKind(instance.kind);
    const update: Partial<State> = {
      cProviderInstanceId: instance.id,
      cTool: uiTool,
      menu: null,
      comboQ: "",
      cLiveSources: [],
    };
    if (instance.transport !== "claude-pty") update.cClaudeChrome = false;
    if (uiTool !== "claude" && uiTool !== "codex") update.cRuntimeMode = "approval-required";
    controller.setState(update as any);
  };
  const { hostList, cmItems, cmSearch, cmPlaceholder, cmEmptyText, cmStyle, cmPosition } =
    buildComposerMenuModel({
      state,
      projects,
      machines,
      colors: C,
      toolColor: controller.toolColor,
      toolAvailability: (tool) => controller.toolAvailability(tool),
      setComposeValue: (key, value) => {
        const update: Partial<State> = {
          [key]: value,
          cContextId: key === "cProject" ? "" : state.cContextId,
          menu: null,
          comboQ: "",
        } as Partial<State>;
        if (key === "cTool" || key === "cHost") update.cLiveSources = [];
        if (key === "cHost" && value !== state.cHost) {
          // Switching machines is nearly always "same work, other box". Keep the
          // selected project when the new host also has it and let the context id
          // re-resolve to that host's checkout; only drop the selection when the
          // project genuinely isn't deployed there.
          const carriesProject = projectsAvailableOnMachine(projects, machines, value).some(
            (project) => project.id === state.cProject || project.name === state.cProject,
          );
          if (!carriesProject) update.cProject = "";
          update.cContextId = "";
        }
        if (key === "cTool" && value !== "claude") update.cClaudeChrome = false;
        if (key === "cTool" && value !== "claude" && value !== "codex") {
          update.cRuntimeMode = "approval-required";
        }
        controller.setState(update as any);
      },
      providerInstances,
      selectedProviderInstanceId: selectedProvider.instanceId,
      openAddProfile: () => controller.openAddProfile(),
      openManageProfiles: () => controller.openManageProfiles(),
      // Picking an instance stamps both its id (threaded to the daemon on start)
      // and its kind's UI tool (so availability / toggle / accent logic follows).
      selectProviderInstance,
      windowHeight: typeof window !== "undefined" ? window.innerHeight : 800,
    });

  const wt = state.cWorktree;
  const selectedHost = hostList.find((host) => host.value === state.cHost);
  const selectedMachine = machines.find(
    (machine) => machine.id === state.cHost || machine.name === state.cHost,
  );
  const daemonRuntimeModes = selectedMachine?.runtimeModes ?? LEGACY_SESSION_RUNTIME_MODES;
  const transportRuntimeModes = selectedProvider.instance
    ? runtimeModesForTransport(selectedProvider.instance.transport)
    : SESSION_RUNTIME_MODES;
  const supportedRuntimeModes = SESSION_RUNTIME_MODES.filter(
    (mode) => daemonRuntimeModes.includes(mode) && transportRuntimeModes.includes(mode),
  );
  const runtimeModeSupported = supportedRuntimeModes.includes(state.cRuntimeMode);
  const availableProjects = projectsAvailableOnMachine(projects, machines, state.cHost);
  const selectedProject = availableProjects.find(
    (project) => project.id === state.cProject || project.name === state.cProject,
  );
  const selectedDeployments = selectedProject?.deps.filter(
    (deployment) => deployment.machineId === selectedMachine?.id,
  );
  const wtProvisioningNeeded = Boolean(
    wt &&
    selectedHost &&
    selectedProject &&
    selectedMachine?.wtAvailable &&
    !selectedDeployments?.some((deployment) => deployment.wtProvisioned === true),
  );
  const currentToolAvailability = controller.toolAvailability(state.cTool);
  const startDisabled =
    selectedMachine?.canStart === false ||
    (!state.cPrompt.trim() && !state.cInitialInput?.attachments?.length) ||
    !selectedHost ||
    !selectedProject ||
    !currentToolAvailability.runnable ||
    wtProvisioningNeeded ||
    state.sessionStartSubmitting ||
    !runtimeModeSupported;
  const runtimeMode = state.cRuntimeMode;
  const chrome = state.cClaudeChrome;
  const runtimeModeVisible = state.cTool === "claude" || state.cTool === "codex";
  const chromeVisible = selectedProvider.instance?.transport === "claude-pty";
  const libraryOverlay = state.cLibraryOverlay;
  // Claude and Codex profiles materialize overlays for structured and PTY sessions.
  const overlaySupported =
    sourceRuntimeAdapter === "claude-code" || sourceRuntimeAdapter === "codex-cli";
  const libraryOptions = overlaySupported
    ? buildComposerLibraryOptions({
        mcps: controller.mcps ?? [],
        hostId: controller.selectedHostId(),
        runtimeAdapter: sourceRuntimeAdapter,
      })
    : [];
  const bundleOptions = overlaySupported
    ? buildComposerBundleOptions({
        presets: controller.presets ?? [],
        attached: libraryOverlay?.items ?? [],
        runtimeAdapter: sourceRuntimeAdapter,
      })
    : [];
  const libraryItemLabel = composerLibraryItemLabels({
    mcps: controller.mcps ?? [],
    managedSkills: controller.managedSkills ?? [],
  });
  const overlayPreset = libraryOverlay?.presetId
    ? controller.presets.find((preset: any) => preset.id === libraryOverlay.presetId)
    : undefined;
  const overlayNames = (libraryOverlay?.items ?? []).map((item) =>
    item.kind === "skill"
      ? (controller.managedSkills.find((asset: any) => asset.id === item.assetId)?.name ??
        `Missing: ${item.assetId}`)
      : (controller.mcps.find((asset: any) => asset.id === item.assetId)?.name ??
        `Missing: ${item.assetId}`),
  );
  const daemonLaunches = (controller.store.snapshot.sessionLaunches ??
    []) as SessionLaunchOperation[];
  const daemonLaunchesById = new Map(daemonLaunches.map((operation) => [operation.id, operation]));
  const capturedLaunchesById = new Map(
    state.sessionLaunchOperations.map((captured) => [captured.operationId, captured]),
  );
  const retainedLaunchIds = retainedSessionLaunchOperationIds(
    daemonLaunches,
    state.sessionLaunchAutoFocus ? [state.sessionLaunchAutoFocus.operationId] : [],
  );
  const recoveredLaunches: SessionComposerLaunch[] = daemonLaunches
    .filter(
      (operation) => retainedLaunchIds.has(operation.id) && !capturedLaunchesById.has(operation.id),
    )
    .map((operation) => {
      const recoveredSession = operation.sessionId
        ? controller.store.snapshot.sessions?.find(
            (session: any) => session.id === operation.sessionId,
          )
        : undefined;
      const recoveredContextId = operation.contextId ?? recoveredSession?.contextId;
      const recoveredProject = operation.projectId
        ? projects.find((project) => project.id === operation.projectId)
        : projects.find((project) =>
            project.deps.some(
              (deployment) =>
                deployment.machineId === operation.hostId &&
                deployment.contextId === recoveredContextId,
            ),
          );
      const recoveredMachine = machines.find((machine) => machine.id === operation.hostId);
      return {
        operationId: operation.id,
        idempotencyKey: operation.idempotencyKey,
        submissionSequence: 0,
        hostId: operation.hostId,
        hostLabel: recoveredMachine?.name ?? operation.hostId,
        projectId: operation.projectId ?? recoveredProject?.id ?? "",
        projectLabel: recoveredProject?.name ?? "Workspace",
        contextId: recoveredContextId,
        prompt: operation.prompt ?? recoveredSession?.prompt ?? "Recovered session launch",
      };
    });
  const visibleLaunches = state.sessionLaunchOperations
    .filter(
      (captured) =>
        !daemonLaunchesById.has(captured.operationId) ||
        retainedLaunchIds.has(captured.operationId),
    )
    .concat(recoveredLaunches)
    .sort((left, right) => {
      const leftCreatedAt = daemonLaunchesById.get(left.operationId)?.createdAt ?? "";
      const rightCreatedAt = daemonLaunchesById.get(right.operationId)?.createdAt ?? "";
      return (
        rightCreatedAt.localeCompare(leftCreatedAt) ||
        right.submissionSequence - left.submissionSequence ||
        right.operationId.localeCompare(left.operationId)
      );
    });
  const launchOperations: SessionComposerLaunchRenderModel[] = visibleLaunches.map((captured) => {
    const operation = daemonLaunchesById.get(captured.operationId);
    const phase: SessionLaunchPhase = operation?.phase ?? "queued";
    const actionPending = state.sessionLaunchActionPendingIds.includes(captured.operationId);
    return {
      operationId: captured.operationId,
      idempotencyKey: captured.idempotencyKey,
      hostId: captured.hostId,
      hostLabel: captured.hostLabel,
      projectId: captured.projectId,
      projectLabel: captured.projectLabel,
      contextId: captured.contextId,
      prompt: captured.prompt,
      sessionId: operation?.sessionId,
      phase,
      message: operation?.message ?? "Waiting for launch status…",
      error: operation?.error ?? "",
      queuePosition: operation?.queuePosition,
      attempt: operation?.attempt ?? 0,
      cancelable: !["ready", "failed", "canceling", "canceled"].includes(phase),
      retryable: phase === "failed" || phase === "canceled",
      actionPending,
      actionError: state.sessionLaunchActionErrors[captured.operationId] ?? "",
      cancel: () => void controller.cancelSessionLaunch(captured.operationId),
      retry: () => void controller.retrySessionLaunch(captured.operationId),
      open:
        phase === "ready" && operation?.sessionId
          ? () => controller.selectSession(operation.sessionId)
          : undefined,
    };
  });

  const conversationAvailable =
    controller.store.snapshot.hosts
      ?.find(
        (host: import("@agent-canvas/shared").HostRecord) =>
          host.id === controller.selectedHostId(),
      )
      ?.capabilities.some(
        (capability: import("@agent-canvas/shared").HostCapability) =>
          capability.id === "coding.conversation.v1" && capability.available,
      ) === true;
  return {
    conversationAvailable,
    cPrompt: state.cPrompt,
    composeHostId: controller.selectedHostId(),
    composeContextId:
      controller.selectedContextId?.(controller.selectedHostId()) ?? state.cContextId,
    composeProjectId: selectedProject?.id,
    composeProviderInstanceId: selectedProvider.instanceId,
    composeProviderInstance: selectedProvider.instance,
    composeHost: controller.store.snapshot.hosts?.find(
      (host: import("@agent-canvas/shared").HostRecord) => host.id === controller.selectedHostId(),
    ),
    composeProviders: pickerProviderInstances(providerInstances).map((instance) => ({
      id: instance.id,
      label: instance.label,
      kind: instance.kind,
      disabled: !controller.toolAvailability(uiToolForKind(instance.kind)).runnable,
      reason: controller.toolAvailability(uiToolForKind(instance.kind)).runnable
        ? undefined
        : controller.toolAvailability(uiToolForKind(instance.kind)).meta,
    })),
    selectComposeProvider: (id: string) => {
      const instance = pickerProviderInstances(providerInstances).find(
        (instance) => instance.id === id,
      );
      if (instance && controller.toolAvailability(uiToolForKind(instance.kind)).runnable)
        selectProviderInstance(instance);
    },
    manageComposeProviders: () => controller.openManageProfiles(),
    onStructuredDraft: (
      input: import("@agent-canvas/shared").StructuredTurnInput,
      draftId: string,
    ) =>
      controller.setState({
        cPrompt: input.text,
        cInitialInput: conversationAvailable ? input : undefined,
        cInitialDraftId: conversationAvailable ? draftId : undefined,
        sessionStartError: "",
      }),
    startStructuredSession: async (
      input: import("@agent-canvas/shared").StructuredTurnInput,
      draftId: string,
    ) => {
      await new Promise<void>((resolve) =>
        controller.setState(
          {
            cPrompt: input.text,
            cInitialInput: conversationAvailable ? input : undefined,
            cInitialDraftId: conversationAvailable ? draftId : undefined,
          },
          resolve,
        ),
      );
      const operation = await controller.startSession({ throwOnFailure: true });
      if (!operation)
        throw new Error(
          controller.state.sessionStartError ||
            "Session was not queued. Check the host, project and provider.",
        );
      return operation;
    },
    onPrompt: (e: any) => controller.setState({ cPrompt: e.target.value, sessionStartError: "" }),
    cProject: selectedProject?.name ?? "Select project",
    cHost: selectedHost?.label ?? "Select machine",
    projectDisabled: !selectedHost,
    cTool: state.cTool,
    // The brand is carried by the profile button's icon, so its label spends its
    // width on the transport instead of repeating "Claude". `cProfileKind` picks
    // the mark; the full "Label · Brand · transport" string moves to the tooltip
    // so nothing that used to be readable became unreachable.
    cProfileKind: selectedProvider.instance?.kind,
    cProfileLabel: selectedProvider.instance
      ? providerTransportLabel(selectedProvider.instance.transport)
      : state.cTool,
    cProfileTooltip: selectedProvider.instance
      ? `${selectedProvider.instance.label} · ${providerInstanceOptionLabel(selectedProvider.instance)}`
      : "Provider profile · harness · transport",
    sourceContext: state.cSourceCanvas
      ? {
          nodeCount: state.cSourceCanvas.composedNodeIds.length,
          hasPinnedSource: Boolean(state.cSourceCanvas.contextPackageId),
          warnings: state.cSourceCanvas.warnings,
          warningCount: state.cSourceCanvas.warnings.length,
          hasWarnings: state.cSourceCanvas.warnings.length > 0,
          onClear: () => controller.setState({ cSourceCanvas: null }),
        }
      : null,
    libraryOverlay: libraryOverlay
      ? {
          name: overlayPreset?.name ?? "Temporary Library setup",
          itemText: overlayNames.join(" · "),
          count: libraryOverlay.items.length,
          onClear: () => controller.setState({ cLibraryOverlay: null }),
        }
      : null,
    sources: {
      hostId: controller.selectedHostId(),
      runtimeAdapter: sourceRuntimeAdapter,
      prompt: state.cPrompt,
      selected: state.cLiveSources,
      supported: sourcesSupported,
      onAttach: (request: any, label: string, replaceHash: boolean) =>
        controller.setState((current: State) => ({
          cPrompt: replaceHash ? replaceSourceHash(current.cPrompt, label) : current.cPrompt,
          cLiveSources: [
            ...current.cLiveSources.filter(
              (source) => source.integrationInstanceId !== request.integrationInstanceId,
            ),
            request,
          ],
          sessionStartError: "",
        })),
      onRemove: (integrationInstanceId: string) =>
        controller.setState((current: State) => ({
          cLiveSources: current.cLiveSources.filter(
            (source) => source.integrationInstanceId !== integrationInstanceId,
          ),
          sessionStartError: "",
        })),
      onManage: () => controller.setState({ view: "sources", detailMode: "session", menu: null }),
      libraryOptions,
      libraryAttached: libraryOverlay?.items ?? [],
      libraryLabel: libraryItemLabel,
      librarySupported: overlaySupported,
      onAttachLibrary: (assetId: string) =>
        controller.setState((current: State) => ({
          cLibraryOverlay: withLibraryOverlayItem(current.cLibraryOverlay, {
            kind: "mcp",
            assetId,
          }),
          sessionStartError: "",
        })),
      bundleOptions,
      onAttachBundle: (presetId: string) => {
        const preset = (controller.presets ?? []).find(
          (candidate: { id: string }) => candidate.id === presetId,
        );
        if (!preset) return;
        controller.setState((current: State) => ({
          cLibraryOverlay: withLibraryBundle(current.cLibraryOverlay, preset),
          sessionStartError: "",
        }));
      },
      onRemoveLibrary: (item: LibraryAssetRef) =>
        controller.setState((current: State) => ({
          cLibraryOverlay: withoutLibraryOverlayItem(current.cLibraryOverlay, item),
          sessionStartError: "",
        })),
      onManageLibrary: () => controller.setState({ view: "library", menu: null }),
      // The Library snapshot is only fetched when the Library view opens, so
      // without this the picker's MCP section is empty for anyone who has not
      // been there this session.
      ensureLibrary: () => void controller.ensureLibraryLoaded?.(),
    },
    sessionStartError: state.sessionStartError,
    sessionStartSubmitting: state.sessionStartSubmitting,
    launchOperations,
    wtProvisioning: wtProvisioningNeeded
      ? {
          message: `${selectedProject?.name} needs a .wt/worktrees.json before wt can provision worktrees.`,
          configure: () => controller.startWtProvisioningSession(),
        }
      : null,
    hostDot: selectedHost?.dot ?? C.gray,
    toolDot: controller.toolColor[state.cTool] || "#9b9ba6",
    startDisabled,
    startLabel: state.sessionStartSubmitting ? "Enqueuing…" : "Start",
    startCursor: startDisabled ? "not-allowed" : "pointer",
    startOpacity: startDisabled ? ".48" : "1",
    runtimeMode,
    runtimeModeLabel: runtimeModeSupported
      ? RUNTIME_MODE_COPY[runtimeMode].label
      : `Unsupported: ${runtimeMode}`,
    runtimeModeTitle: runtimeModeSupported
      ? RUNTIME_MODE_COPY[runtimeMode].description
      : `The selected daemon/provider transport does not advertise ${runtimeMode}.`,
    runtimeModeWarning: runtimeModeSupported
      ? ""
      : "Selected daemon or provider cannot enforce this mode",
    // Permission mode is the one composer control whose wrong setting is
    // expensive, and it used to read as the same grey ghost button as "which
    // machine". The tone drives a design-system Token color, so escalating
    // permission is visible without reading the label: grey while every action
    // is still approved, green once edits land unattended, blue when the
    // provider's reviewer decides, red at full access (and red for a mode this
    // daemon/transport cannot enforce, which is equally worth stopping at).
    runtimeModeTone: (!runtimeModeSupported || runtimeMode === "full-access"
      ? "red"
      : runtimeMode === "auto"
        ? "blue"
        : runtimeMode === "auto-accept-edits"
          ? "green"
          : "gray") as "red" | "blue" | "green" | "gray",
    runtimeModeSupported,
    runtimeModeVisible,
    runtimeModeOptions: (supportedRuntimeModes.length
      ? supportedRuntimeModes
      : (["approval-required"] as State["cRuntimeMode"][])
    ).map((mode) => ({ value: mode, ...RUNTIME_MODE_COPY[mode] })),
    setRuntimeMode: (mode: State["cRuntimeMode"]) => controller.setState({ cRuntimeMode: mode }),
    worktree: wt,
    chrome,
    chromeVisible,
    menu: {
      toggleProject: (e: any) => controller.openComposerMenu("project", e),
      toggleHost: (e: any) => controller.openComposerMenu("host", e),
      toggleTool: (e: any) => controller.openComposerMenu("tool", e),
    },
    composerMenuOpen: state.menu !== null && state.detailMode === "compose",
    closeComposerMenu: () => controller.setState({ menu: null, comboQ: "" }),
    cmenu: {
      style: cmStyle,
      position: cmPosition,
      showSearch: cmSearch,
      q: state.comboQ,
      onQ: (e: any) => controller.setState({ comboQ: e.target.value }),
      onQValue: (value: string) => controller.setState({ comboQ: value }),
      placeholder: cmPlaceholder,
      emptyText: cmEmptyText,
      items: cmItems,
      empty: cmItems.length === 0,
    },
    toggleWorktree: () => controller.setState((s2: any) => ({ cWorktree: !s2.cWorktree })),
    toggleClaudeChrome: () =>
      controller.setState((s2: any) => ({ cClaudeChrome: !s2.cClaudeChrome })),
    startSession: () => controller.startSession(),
  };
}
