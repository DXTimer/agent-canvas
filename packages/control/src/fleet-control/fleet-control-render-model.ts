import type { WorkflowTab } from "./workflow-tabs";
import type { SettingsSectionId } from "./settings-sections";
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { LibraryAssetRef, LibraryManagedSkill, LibraryPreset } from "@agent-canvas/shared";
import { buildAddProjectDialogModel } from "./add-project-dialog-model";
import { buildAddProjectMachineModel } from "./add-project-machine-model";
import { buildCommandPaletteModel } from "./command-palette-model";
import { buildFleetCanvasModel } from "./fleet-canvas-model";
import { buildFleetMachineRows } from "./fleet-machine-rows";
import { buildFleetShellModel } from "./fleet-shell-model";
import { buildForkDialogModel } from "./fork-dialog-model";
import { buildHostRegistrationDialogModel } from "./host-registration-dialog-model";
import { buildInsightsModelFromSummary } from "./insights-model";
import { buildProjectRenderModel } from "./project-render-model";
import { buildSelectedSessionDetailModel } from "./selected-session-detail-model";
import { buildSessionComposerModel } from "./session-composer-model";
import { buildSessionSegments } from "./session-segments";
import { togglePinnedProject, writePinnedProjects } from "./pinned-projects-store";
import { MONO } from "../ui/fonts";
import type { Mcp, Skill } from "../data/library";
import type { FleetStore } from "../data/store";
import type {
  CanvasNode,
  Link,
  Machine,
  Project,
  SetFleetState,
  Session,
  State,
  Status,
} from "./types";
import type { SessionRecord } from "@agent-canvas/shared";
import { buildBulkSessionCleanupPlan, type BulkCleanupTarget } from "./bulk-session-cleanup-plan";
import { buildSessionRelocationViewModel } from "./session-relocation-model";
import { preferredComposerHostForProject } from "./session-compose-controller-methods";

type StatusMeta = { short: string; label: string; color: string; glyph: string; anim: boolean };

/**
 * `this` context `buildFleetControlRenderModel` is `.call`ed with — the
 * subset of `FleetControl` this render pass reads. `buildFleetCanvasModel`,
 * `buildSessionComposerModel`, `buildProjectRenderModel`, and
 * `buildForkDialogModel` also receive `this` (as `controller`) but declare it
 * `any`, so they impose no additional requirement here.
 */
export interface FleetControlRenderContext {
  C: Record<string, string>;
  state: State;
  store: FleetStore;
  statusMeta: Record<Status, StatusMeta>;
  toolColor: Record<string, string>;
  nodes: CanvasNode[];
  links: Link[];
  skills: Skill[];
  mcps: Mcp[];
  managedSkills: LibraryManagedSkill[];
  presets: LibraryPreset[];

  currentSessions(): Session[];
  currentMachines(): Machine[];
  currentProjects(): Project[];
  canSetupProjectOn(machine: Machine): boolean;

  // Call sites (session-segments.ts, selected-session-detail-model.ts) each
  // declare their own narrower local `StatusMeta` (glyph+color, or
  // glyph+color+short) — this only needs what FleetControl.glyphStyleFor
  // itself reads.
  glyphStyleFor(meta: { color: string; anim?: boolean }, size?: number): string;
  setState: SetFleetState;

  selectSession(sessionId: string, shiftKey?: boolean): void;
  onSessionListInteraction?(): void;
  loadReviewIfNeeded(sessionId: string): void;
  clearMultiSelection(): void;
  newSession(): void;
  newSessionForProject(projectId: string): boolean;
  scheduleSessionSearch(query: string): void;

  markReviewReviewed(sessionId: string, itemId?: string): Promise<unknown>;
  sendFollowUp(sessionId: string, text: string): Promise<unknown>;
  renameSession(sessionId: string, title: string): Promise<unknown>;
  respondToApproval(
    sessionId: string,
    requestId: string,
    decision: "allow" | "deny",
    note?: string,
    identity?: import("@agent-canvas/shared").ApprovalOccurrence & {
      actionId: string;
      choiceId?: string;
    },
  ): Promise<unknown>;
  respondToUserInput(sessionId: string, requestId: string, text: string): Promise<unknown>;
  revealSessionWorktree(sessionId: string): Promise<unknown>;
  updateSessionLibraryOverlay(
    sessionId: string,
    items: LibraryAssetRef[],
    apply: "restart" | "next-start",
  ): Promise<unknown>;
  ensureLibraryLoaded(): Promise<unknown>;
  loadLibrary(): Promise<unknown>;
  restartSession(sessionId: string): Promise<unknown>;
  openForkDialog(sessionId: string): void;
  stopSelectedSession(sessionId: string): Promise<unknown>;
  setSessionDisposition(sessionId: string, disposition: "done" | "discarded"): Promise<unknown>;
  cleanupWorkspaceContext(sessionId: string, contextId: string): Promise<unknown>;
  cancelWorkspaceCleanup(operationId: string): Promise<unknown>;
  retryWorkspaceCleanup(operationId: string): Promise<unknown>;
  openSessionRelocation(sessionId: string): void;
  retrySessionRelocation(operationId: string): Promise<unknown>;
  closeSessionRelocation(): void;
  submitSessionRelocation(): Promise<unknown>;

  sendBulkFollowUp(sessionIds: string[], text: string): Promise<unknown>;
  stopBulkSessions(sessionIds: string[]): Promise<unknown>;
  cleanupBulkSessionWorkspaces(
    cleanupTargets: BulkCleanupTarget[],
    disposition: "done" | "discarded",
  ): Promise<unknown>;
  deleteBulkSessions(sessionIds: string[]): Promise<unknown>;
  deleteAndCleanupBulkSessions(
    sessionIds: string[],
    cleanupTargets: BulkCleanupTarget[],
  ): Promise<unknown>;

  openSessionsForHost(hostId: string): void;
  retryMachine(machineId: string): Promise<unknown>;
  restartMachineDaemon(machineId: string): Promise<unknown>;
  runSetup(machineId: string): void;
  runUpdate(machineId: string): void;
  openEditMachine(machineId: string): void;
  openManualPairMachine(machineId: string): void;
  openRegisterMachine(address?: string): void;
  submitRegisterHost(): Promise<unknown>;
  testRegisterHost(): Promise<unknown>;

  toggleApMachine(machineId: string): void;
  setApPath(machineId: string, path: string): void;
  submitAddProject(): Promise<unknown>;

  // buildLib is itself declared `(st: State): any` on FleetControl (out of
  // this unit's scope).
  buildLib(state: State): any;
  loadInsightsUsagePage(append: boolean): Promise<unknown>;

  claimSessionListFocus: () => void;
  claimSessionTerminalFocus: () => void;
  focusSessionList: () => void;

  closeProfilesPanel(): void;
  loadProviderCatalog: (hostId?: string) => Promise<unknown>;
  createProviderInstance(request: unknown): Promise<unknown>;
  updateProviderInstance(id: string, request: unknown, hostId?: string): Promise<unknown>;
  deleteProviderInstance(id: string, hostId?: string): Promise<unknown>;
}

export function buildFleetControlRenderModel(this: FleetControlRenderContext) {
  const C = this.C,
    st = this.state;
  const sessions = this.currentSessions();
  const machines = this.currentMachines();
  const projects = this.currentProjects();
  const sessionHostFilter = st.sessionHostFilter
    ? this.store.snapshot.hosts.find((host) => host.id === st.sessionHostFilter)
    : undefined;

  // segments
  const {
    sessionsForSelectedHost,
    frequentRows,
    projectGroups: baseProjectGroups,
  } = buildSessionSegments({
    sessions,
    query: st.query,
    selectedSessionHostId: st.sessionHostFilter || undefined,
    hosts: this.store.snapshot.hosts,
    sessionRelocations: this.store.snapshot.sessionRelocations,
    selectedId: st.selectedId,
    contentMatchIds: new Set(st.sessionSearchMatchIds),
    selectedIds: st.selectedSessionIds,
    expandedGroups: st.sessionExpandedGroups,
    pinnedProjects: new Set(st.pinnedProjects),
    frequentSessionIds: st.frequentSessionIds,
    detailMode: st.detailMode,
    colors: C,
    statusMeta: this.statusMeta,
    toolColor: this.toolColor,
    glyphStyleFor: (meta, size) => this.glyphStyleFor(meta, size),
    selectSession: (sessionId, shiftKey) => this.selectSession(sessionId, shiftKey),
    toggleGroup: (groupKey) =>
      this.setState((state: State) => ({
        sessionExpandedGroups: {
          ...state.sessionExpandedGroups,
          [groupKey]: !state.sessionExpandedGroups[groupKey],
        },
      })),
    togglePin: (project) =>
      this.setState((state: State) => {
        const pinnedProjects = togglePinnedProject(state.pinnedProjects, project);
        writePinnedProjects(pinnedProjects);
        return { pinnedProjects };
      }),
  });
  const projectGroups = baseProjectGroups.map((group) => {
    // Session history is grouped by the display name retained on old records.
    // Only a unique current project may become a composer target; historical,
    // unassigned, or ambiguous names keep a disabled action instead of silently
    // selecting some other project.
    const matches = projects.filter((project) => project.name === group.label);
    const project = matches.length === 1 ? matches[0] : undefined;
    const host = project
      ? preferredComposerHostForProject(project, machines, st.cHost, st.cTool)
      : undefined;
    return {
      ...group,
      onNewSession: project && host ? () => this.newSessionForProject(project.id) : undefined,
    };
  });

  const sel = buildSelectedSessionDetailModel({
    sessionsForSelectedHost,
    selectedId: st.selectedId,
    sessionRecords: this.store.snapshot.sessions,
    contexts: this.store.snapshot.contexts,
    workspaceCleanups: this.store.snapshot.workspaceCleanups,
    hosts: this.store.snapshot.hosts,
    sessionRelocations: this.store.snapshot.sessionRelocations,
    runtimeEvents: this.store.snapshot.runtimeEvents,
    runtimeEventEntries: this.store.snapshot.runtimeEventEntries,
    conversationReplayVersions: this.store.conversationReplayVersions,
    resolvedRequestIds: this.store.snapshot.resolvedRequestIds,
    approvalLifecycles: this.store.snapshot.approvalLifecycles,
    approvalRecovery: this.store.approvalRecovery,
    refreshApprovals: (sessionId) => this.store.seedRuntimeEvents(sessionId),
    storeLoaded: this.store.loaded,
    state: st,
    statusMeta: this.statusMeta,
    glyphStyleFor: (meta, size) => this.glyphStyleFor(meta, size),
    markReviewReviewed: (sessionId, itemId) => void this.markReviewReviewed(sessionId, itemId),
    sendFollowUp: (sessionId, text) => this.sendFollowUp(sessionId, text),
    renameSession: (sessionId, title) => this.renameSession(sessionId, title),
    respondToApproval: (sessionId, requestId, decision, note, identity) =>
      this.respondToApproval(sessionId, requestId, decision, note, identity),
    respondToUserInput: (sessionId, requestId, text) =>
      this.respondToUserInput(sessionId, requestId, text),
    revealSessionWorktree: (sessionId) => void this.revealSessionWorktree(sessionId),
    restartSession: (sessionId) => void this.restartSession(sessionId),
    libraryMcps: this.mcps,
    libraryManagedSkills: this.managedSkills,
    updateSessionLibraryOverlay: (sessionId, items, apply) =>
      void this.updateSessionLibraryOverlay(sessionId, items, apply),
    ensureLibraryLoaded: () => void this.ensureLibraryLoaded(),
    openForkDialog: (sessionId) => this.openForkDialog(sessionId),
    stopSelectedSession: (sessionId) => this.stopSelectedSession(sessionId),
    setSessionDisposition: (sessionId, disposition) =>
      void this.setSessionDisposition(sessionId, disposition),
    cleanupWorkspaceContext: (sessionId, contextId) =>
      void this.cleanupWorkspaceContext(sessionId, contextId),
    cancelWorkspaceCleanup: (operationId) => void this.cancelWorkspaceCleanup(operationId),
    retryWorkspaceCleanup: (operationId) => void this.retryWorkspaceCleanup(operationId),
    openSessionRelocation: (sessionId) => this.openSessionRelocation(sessionId),
    retrySessionRelocation: (operationId) => void this.retrySessionRelocation(operationId),
  });
  const selectedSessions = sessions.filter((session: Session) =>
    st.selectedSessionIds.includes(session.id),
  );
  const terminalStatuses = new Set(["finished", "failed", "stopped", "archived"]);
  const stoppableSessionIds = this.store.snapshot.sessions
    .filter(
      (session: SessionRecord) =>
        st.selectedSessionIds.includes(session.id) && !terminalStatuses.has(session.status),
    )
    .map((session: SessionRecord) => session.id);
  const selectedSessionIds = selectedSessions.map((session: Session) => session.id);
  const cleanupPlan = buildBulkSessionCleanupPlan({
    selectedSessionIds,
    sessions: this.store.snapshot.sessions,
    contexts: this.store.snapshot.contexts,
    workspaceCleanups: this.store.snapshot.workspaceCleanups,
  });
  const bulkSelection =
    selectedSessions.length > 1
      ? {
          sessions: selectedSessions.map((session: Session) => ({
            id: session.id,
            name: session.name,
            host: session.host,
            project: session.project,
            status: session.status,
            glyph: this.statusMeta[session.status].glyph,
            color: this.statusMeta[session.status].color,
          })),
          stoppableCount: stoppableSessionIds.length,
          selectedContextCount: cleanupPlan.selectedContextCount,
          cleanupEligibleCount: cleanupPlan.cleanupTargets.length,
          deleteAndCleanupEligibleCount: cleanupPlan.deleteAndCleanupTargets.length,
          onClear: () => this.clearMultiSelection(),
          onSendMessage: (text: string) => this.sendBulkFollowUp(selectedSessionIds, text),
          onStop: () => this.stopBulkSessions(stoppableSessionIds),
          onMarkDoneAndRemove: () =>
            this.cleanupBulkSessionWorkspaces(cleanupPlan.cleanupTargets, "done"),
          onDiscardAndRemove: () =>
            this.cleanupBulkSessionWorkspaces(cleanupPlan.cleanupTargets, "discarded"),
          onDelete: () => this.deleteBulkSessions(selectedSessionIds),
          onDeleteAndCleanup: () =>
            this.deleteAndCleanupBulkSessions(
              selectedSessionIds,
              cleanupPlan.deleteAndCleanupTargets,
            ),
        }
      : null;

  const composer = buildSessionComposerModel({
    controller: this,
    state: st,
    projects,
    machines,
    colors: C,
  });
  // machines
  const { machineRows, liveCount, fleetSummary, daemonPill } = buildFleetMachineRows({
    machines,
    hosts: this.store.snapshot.hosts,
    colors: C,
    toolColor: this.toolColor,
    fleetActionErrors: st.fleetActionErrors,
    openSessionsForHost: (hostId) => this.openSessionsForHost(hostId),
    retryMachine: (machineId) => void this.retryMachine(machineId),
    restartMachineDaemon: (machineId) => void this.restartMachineDaemon(machineId),
    runSetup: (machineId) => this.runSetup(machineId),
    runUpdate: (machineId) => this.runUpdate(machineId),
    openEditMachine: (machineId) => this.openEditMachine(machineId),
    openManualPairMachine: (machineId) => this.openManualPairMachine(machineId),
  });

  const canvas = buildFleetCanvasModel({ controller: this, state: st, colors: C });

  // palette
  const paletteItems = buildCommandPaletteModel({
    state: st,
    projects,
    sessions,
    machines,
    attention: this.store.snapshot.attention,
    colors: C,
    statusMeta: this.statusMeta,
    monoFont: MONO,
    setView: (view) => this.setState({ view, paletteOpen: false, settingsSection: null }),
    newSession: () => this.newSession(),
    openAddProject: () =>
      this.setState({
        addProjectOpen: true,
        paletteOpen: false,
        view: "projects",
        apName: "",
        apRepo: "",
        apSel: {},
        apPaths: {},
        apBusy: false,
        apError: "",
      }),
    openRegisterMachine: () => this.openRegisterMachine(),
    selectProject: (projectId) =>
      this.setState({ view: "projects", selectedProject: projectId, paletteOpen: false }),
    selectSession: (sessionId) => this.selectSession(sessionId),
    openSessionsForHost: (hostId) => this.openSessionsForHost(hostId),
  });

  const projectRender = buildProjectRenderModel({
    controller: this,
    state: st,
    projects,
    sessions,
    machines,
    colors: C,
  });
  const insights = buildInsightsModelFromSummary({
    summary: this.store.usageSummary,
    usage: this.store.usagePage.records,
    hosts: this.store.snapshot.hosts,
    filters: {
      adapter: st.insightsAdapter,
      model: st.insightsModel,
      hostId: st.insightsHostId,
      status: st.insightsStatus,
      window: st.insightsWindow,
      selectedSessionId: st.insightsSelectedSessionId,
    },
  });

  const { addMachines, selectedCount: apSelN } = buildAddProjectMachineModel({
    state: st,
    machines,
    colors: C,
    machineStatus: projectRender.machineStatus,
    canSetupProjectOn: (machine) => this.canSetupProjectOn(machine),
    toggleMachine: (machineId) => this.toggleApMachine(machineId),
    setMachinePath: (machineId, path) => this.setApPath(machineId, path),
  });
  const addProjectDialog = buildAddProjectDialogModel({
    state: st,
    colors: C,
    addMachines,
    selectedCount: apSelN,
    setState: (update) => this.setState(update as any),
    submitAddProject: () => this.submitAddProject(),
  });
  const forkDialog = buildForkDialogModel(this, st);
  const relocationSession = this.store.snapshot.sessions.find(
    (session: SessionRecord) => session.id === st.relocationSessionId,
  );
  const relocation = {
    open: Boolean(relocationSession),
    model: buildSessionRelocationViewModel({
      session: relocationSession,
      hosts: this.store.snapshot.hosts,
      operations: this.store.snapshot.sessionRelocations,
    }),
    targetHostId: st.relocationTargetHostId,
    targetWorkspacePath: st.relocationTargetWorkspacePath,
    sourceWorkspacePath: relocationSession?.contextSnapshot?.path ?? "",
    busy: st.relocationBusy,
    error: st.relocationError,
    onTargetHostChange: (targetHostId: string) =>
      this.setState({ relocationTargetHostId: targetHostId, relocationError: "" }),
    onTargetWorkspacePathChange: (targetWorkspacePath: string) =>
      this.setState({ relocationTargetWorkspacePath: targetWorkspacePath, relocationError: "" }),
    onClose: () => this.closeSessionRelocation(),
    onSubmit: () => void this.submitSessionRelocation(),
    onRetry: () => {
      const operation = this.store.snapshot.sessionRelocations.find(
        (item) => item.sessionId === relocationSession?.id,
      );
      if (operation) void this.retrySessionRelocation(operation.id);
    },
  };
  const registerDialog = buildHostRegistrationDialogModel({
    state: st,
    setState: (update) => this.setState(update as any),
    submitRegister: () => void this.submitRegisterHost(),
    testRegister: () => void this.testRegisterHost(),
  });

  const shell = buildFleetShellModel({
    state: st,
    sessions,
    projects,
    liveCount,
    nodeCount: this.nodes.length,
    linkCount: this.links.length,
    skillCount: this.skills.length,
    mcpCount: this.mcps.length,
    setView: (view) => this.setState({ view, settingsSection: null }),
    // Also bound straight to onClick handlers, so ignore anything but a section id.
    openSettings: (section?: unknown) =>
      this.setState((s) => ({
        settingsSection:
          typeof section === "string"
            ? (section as SettingsSectionId)
            : (s.settingsSection ?? "general"),
      })),
  });

  return {
    ...shell,
    automationLibrary: {
      mcps: this.mcps,
      managedSkills: this.managedSkills,
      presets: this.presets,
      ensureLibrary: () => void this.ensureLibraryLoaded(),
      reloadLibrary: () => void this.loadLibrary(),
      libraryLoading: st.libraryLoading,
      libraryError: st.libraryError,
      onManageLibrary: () => this.setState({ view: "library", settingsSection: null }),
    },
    workspaceNavigation: {
      openAllSessions: () =>
        this.setState({
          view: "sessions",
          sessionSidepanelCollapsed: false,
          sessionHostFilter: "",
        }),
      projects: [...projects]
        .sort(
          (a, b) =>
            Number(st.pinnedProjects.includes(b.name)) - Number(st.pinnedProjects.includes(a.name)),
        )
        .map((project) => ({
          id: project.id,
          name: project.name,
          selected: st.view === "projects" && st.selectedProject === project.id,
          open: () => this.setState({ view: "projects", selectedProject: project.id }),
          create: () => {
            this.newSessionForProject(project.id);
          },
          sessions: sessions
            .filter(
              (session) =>
                project.deps.some(
                  (deployment) =>
                    deployment.contextId === session.contextId &&
                    deployment.machineId === session.hostId,
                ) ||
                (session.project === project.name &&
                  projects.filter((candidate) => candidate.name === project.name).length === 1),
            )
            .slice(0, 8)
            .map((session) => ({
              id: session.id,
              name: session.name,
              status: session.status,
              open: () => {
                this.selectSession(session.id);
                this.setState({ view: "sessions", sessionSidepanelCollapsed: true });
              },
            })),
        })),
    },
    lib: this.buildLib(st),
    // Durable Workstreams surface: persisted pull requests come from the real
    // bootstrap snapshot, and the selection is route-owned.
    workflowPullRequests: this.store.snapshot.pullRequests,
    providerInstances: this.store.snapshot.providerInstances,
    addHeartbeat: (sessionId: string) =>
      this.setState({
        view: "automations",
        settingsSection: null,
        automationHeartbeatSessionId: sessionId,
      }),
    workflowContexts: this.store.snapshot.contexts,
    workflowSessions: this.store.snapshot.sessions,
    workflowApprovalStore: this.store,
    openDiscoveredSession: async (sessionId: string) => {
      await this.store.loadInitial(sessionId);
      this.setState({ sessionHostFilter: "", query: "" });
      this.selectSession(sessionId);
    },
    workflowRunId: st.workflowRunId,
    procedureRunId: st.procedureRunId,
    workflowSection: st.workflowSection,
    selectWorkflowSection: (workflowSection?: "procedures") =>
      this.setState({ workflowSection, procedureRunId: "" }),
    workflowId: st.workflowId,
    workflowExtractionId: st.workflowExtractionId,
    workflowTab: st.workflowTab,
    selectWorkflowTab: (workflowTab?: WorkflowTab) => this.setState({ workflowTab }),
    selectWorkflowRun: (runId?: string) =>
      this.setState({ workflowRunId: runId ?? "", procedureRunId: "", workflowSection: undefined }),
    selectProcedureRun: (runId?: string) =>
      this.setState({
        procedureRunId: runId ?? "",
        workflowRunId: "",
        workflowSection: "procedures",
      }),
    selectWorkflow: (workflowId?: string) =>
      this.setState({
        workflowId: workflowId ?? "",
        // Opening a workflow lands on Build; leaving one returns to the list.
        workflowTab: workflowId ? "build" : undefined,
        procedureRunId: "",
        workflowSection: undefined,
      }),
    selectWorkflowExtraction: (workflowExtractionId?: string) =>
      this.setState({
        workflowExtractionId: workflowExtractionId ?? "",
        procedureRunId: "",
        workflowSection: undefined,
      }),
    openWorkflowSession: (sessionId: string) => {
      // Workflow surfaces can already hold this session as their route-owned
      // background selection. Apply the view and exact single-session selection
      // atomically so opening a linked executor cannot remain on the workflow
      // screen when the selected id itself is unchanged.
      this.selectSession(sessionId);
    },
    insights,
    onInsightsAdapter: (value: any) =>
      this.setState({ insightsAdapter: value, insightsSelectedSessionId: "" }),
    onInsightsModel: (value: any) =>
      this.setState({ insightsModel: value, insightsSelectedSessionId: "" }),
    onInsightsHost: (value: any) =>
      this.setState({ insightsHostId: value, insightsSelectedSessionId: "" }),
    onInsightsStatus: (value: any) =>
      this.setState({ insightsStatus: value, insightsSelectedSessionId: "" }),
    onInsightsWindow: (value: any) =>
      this.setState({ insightsWindow: value, insightsSelectedSessionId: "" }),
    selectInsightsSession: (sessionId: string) =>
      this.setState({ insightsSelectedSessionId: sessionId }),
    insightsLoading: this.store.usageSummaryLoading,
    insightsError: this.store.usageSummaryError,
    insightsUsageLoading: this.store.usagePageLoading,
    insightsUsageError: this.store.usagePageError,
    insightsUsageHasMore: Boolean(this.store.usagePage.nextCursor),
    loadMoreInsightsUsage: () => void this.loadInsightsUsagePage(true),
    query: st.query,
    sessionSearchLoading: st.sessionSearchLoading,
    sessionSearchError: st.sessionSearchError,
    // Partial ≠ error: a search that reached only some hosts still returns
    // results, so it is surfaced separately from sessionSearchError.
    sessionSearchPartial: st.sessionSearchPartial,
    sessionSearchFailureMessage: st.sessionSearchFailures
      .map((failure) => `${failure.hostId}: ${failure.message}`)
      .join(" · "),
    onQuery: (e: any) => this.scheduleSessionSearch(e.target.value),
    sessionHostFilter: sessionHostFilter
      ? {
          id: sessionHostFilter.id,
          label: sessionHostFilter.name,
          clear: () => this.setState({ sessionHostFilter: "" }),
        }
      : null,
    sessionListCount: sessionsForSelectedHost.length,
    sessionSidepanelCollapsed: st.sessionSidepanelCollapsed,
    toggleSessionSidepanel: () =>
      this.setState((state: State) => ({
        sessionSidepanelCollapsed: !state.sessionSidepanelCollapsed,
      })),
    newSession: () => this.newSession(),
    loadMoreSessions: () => void this.store.loadMoreSessions().catch(() => undefined),
    sessionsPageLoading: this.store.sessionPageLoading,
    sessionsPageError: this.store.sessionPageError,
    sessionHistoryHasMore: this.store.sessionHistoryHasMore,
    sessionsPagePartial: this.store.sessionPagePartial,
    fleetFreshness: this.store.bootstrapPartial
      ? {
          label: "partial fleet",
          title: this.store.bootstrapFreshness
            .filter((item) => item.state !== "fresh")
            .map((item) => `${item.hostId}: ${item.state}${item.error ? ` (${item.error})` : ""}`)
            .join(" · "),
        }
      : null,
    projectGroups,
    frequentRows,
    onSessionListInteraction: () => this.onSessionListInteraction?.(),
    sessionKeyboardRegion: st.sessionKeyboardRegion,
    sessionFocusRequest: st.sessionFocusRequest,
    claimSessionListFocus: this.claimSessionListFocus,
    claimSessionTerminalFocus: this.claimSessionTerminalFocus,
    focusSessionList: this.focusSessionList,
    composing: st.detailMode === "compose",
    showTerminal: st.detailMode !== "compose",
    bulkSelection,
    bulkSessionNotice: st.bulkSessionNotice,
    dismissBulkSessionNotice: () => this.setState({ bulkSessionNotice: null }),
    sel,
    ...composer,
    machines: machineRows,
    sourceHosts: this.store.snapshot.hosts,
    sourceId: st.sourceId,
    selectSource: (sourceId: string) => this.setState({ sourceId }),
    openSettingsSection: (section: SettingsSectionId) =>
      this.setState({ settingsSection: section }),
    fleetSummary,
    daemonPill,
    openRegister: () => this.openRegisterMachine(),
    projectList: projectRender.projectList,
    ov: projectRender.ov,
    sec: projectRender.sec,
    ...addProjectDialog,
    canvas,
    tldrawLinks: this.links,
    paletteOpen: st.paletteOpen,
    paletteQ: st.paletteQ,
    onPaletteQ: (e: any) => this.setState({ paletteQ: e.target.value, paletteIndex: 0 }),
    onPaletteQValue: (value: string) => this.setState({ paletteQ: value, paletteIndex: 0 }),
    paletteItems,
    openPalette: () => this.setState({ paletteOpen: true, paletteQ: "", paletteIndex: 0 }),
    closePalette: () => this.setState({ paletteOpen: false, paletteIndex: 0 }),
    ...forkDialog,
    relocation,
    ...registerDialog,
    subscriptionProfiles: {
      instances: this.store.allProviderInstances,
      hosts: this.store.snapshot.hosts,
      load: this.loadProviderCatalog,
      manage: () => this.setState({ settingsSection: "providers" }),
    },
    settings: {
      section: st.settingsSection,
      select: (section: SettingsSectionId) => this.setState({ settingsSection: section }),
      close: () => this.setState({ settingsSection: null, providersAdding: false }),
      afterImport: () => this.store.load(),
      hosts: this.store.snapshot.hosts,
      // Settings → Providers reads the FULL catalog off the store (enabled +
      // disabled); mutations delegate to the store, whose emit re-renders this
      // component and refreshes the composer picker's enabled subset.
      providers: {
        adding: st.providersAdding,
        setAdding: (adding: boolean) => this.setState({ providersAdding: adding }),
        instances: this.store.allProviderInstances,
        hosts: this.store.snapshot.hosts,
        onCreate: (request: any) => this.createProviderInstance(request),
        onUpdate: (id: string, request: any, hostId?: string) =>
          this.updateProviderInstance(id, request, hostId),
        onDelete: (id: string, hostId?: string) => this.deleteProviderInstance(id, hostId),
        load: this.loadProviderCatalog,
      },
    },
  };
}

export type FleetControlRenderModel = ReturnType<typeof buildFleetControlRenderModel>;
