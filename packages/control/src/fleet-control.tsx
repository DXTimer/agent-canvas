/* Fleet Control plane — a faithful React implementation of the
 * "Fleet Control.dc.html" design imported from claude.ai/design.
 *
 * The design ships as a self-contained reactive prototype (a `DCLogic` class
 * component with inline-styled markup). React's
 * class-component lifecycle maps onto it 1:1, so this is a direct port:
 *   - the prototype's `state` / `setState` become React state
 *   - imperative interaction fields (drag, pan, resize, link) stay as instance
 *     fields, mutated outside render and re-flushed via a `tick` counter
 *   - `renderVals()` computes every template binding, exactly as the original
 *   - inline `style="..."` strings are parsed by `css()`; `style-hover` becomes
 *     the small <Hov> wrapper
 *
 * Four views (Sessions, Projects, Fleet, Canvas), a command palette, composer
 * dropdowns, and Add-project / Register-machine modals are all implemented.
 */
import React from "react";
import type {
  LibrarySnapshotResponse,
  LibraryAssetRef,
  LibraryManagedSkill,
  LibrarySetup,
  RuntimeAdapter,
  RunCanvasAgentTaskRequest,
  SecretsSnapshotResponse,
  SessionRecord,
} from "@agent-canvas/shared";
import {
  libMachines,
  libNodes,
  seedMcps,
  seedPlugins,
  seedPresets,
  seedSkills,
  type Harness,
  type LibMachine,
  type Mcp,
  type Plugin,
  type Preset,
  type Skill,
} from "./data/library";
import { fleetStore, type FleetStore } from "./data/store";
import * as api from "./data/client";
import { controlRouteState, controlRouteUrl } from "./browser-origin";
import {
  initialWorkspaceRoute,
  restoreWorkspacePreferences,
  routeForState,
  saveWorkspaceState,
} from "./fleet-control/workspace-state";
import { platform, type DesktopNavigation } from "./platform";
import type {
  CanvasNode,
  Frame,
  Link,
  Machine,
  Project,
  Props,
  Session,
  State,
} from "./fleet-control/types";
import * as canvasController from "./fleet-control/canvas-controller-actions";
import type { CanvasSyncState } from "./fleet-control/canvas-store-sync";
import { renderFleetControlFrame } from "./fleet-control/fleet-control-render-frame";
import { SessionProfileScope } from "./fleet-control/SessionProfileScope";
import { buildFleetControlRenderModel } from "./fleet-control/fleet-control-render-model";
import { handleFleetKeyboardShortcut } from "./fleet-control/keyboard-shortcuts";
import * as sessionController from "./fleet-control/session-controller-methods";
import type { BulkCleanupTarget } from "./fleet-control/bulk-session-cleanup-plan";
import * as libraryController from "./fleet-control/library-controller-methods";
import * as hostController from "./fleet-control/host-controller-methods";
import * as insightsController from "./fleet-control/insights-controller-methods";
import * as projectController from "./fleet-control/project-controller-methods";
import * as storeController from "./fleet-control/fleet-store-controller-methods";
import { createInitialFleetState } from "./fleet-control/initial-state";
import {
  sessionComposerConfigurationChanged,
  writeSessionComposerConfiguration,
} from "./fleet-control/session-composer-configuration";
import * as providerInstanceController from "./fleet-control/provider-instance-controller-methods";
import { createCanvasCardModelCache } from "./fleet-control/canvas-card-model";
import { FLEET_COLORS, STATUS_META, TOOL_COLORS } from "./fleet-control/visual-metadata";
import { MONO, SANS } from "./ui/fonts";
import { MaestroConversationShell } from "./fleet-control/MaestroConversationShell";
import { StatusCenterProvider } from "./status/StatusCenter";
import { FrequentSessionTracker, readFrequentSessions } from "./fleet-control/frequent-sessions";
import { BrowserFleetFrame } from "./deployment/BrowserFleetFrame";

/* eslint-disable @typescript-eslint/no-explicit-any */

export class FleetControl extends React.Component<Props, State> {
  C: Record<string, string>;
  statusMeta: any;
  toolColor: Record<string, string>;
  seq: number;
  canvasPromptSaveTimers = new Map<string, number>();
  nodePos: Record<string, { x: number; y: number }>;
  nodeSize: Record<string, number>;
  frames: Frame[];
  nodes: CanvasNode[];
  links: Link[];
  // Memo slot for the tldraw card models (see canvas-card-model.ts). Per
  // instance, never module-global, so two mounted controls cannot share it.
  canvasCardModelCache = createCanvasCardModelCache();
  // Skills + MCP library — client-side model (see ./data/library). Each instance
  // owns mutable copies, mutated in place and re-rendered via `tick`.
  skills: Skill[];
  managedSkills: LibraryManagedSkill[];
  setups: LibrarySetup[];
  mcps: Mcp[];
  presets: Preset[];
  plugins: Plugin[];
  libMachines: LibMachine[] = libMachines;
  libNodes: string[] = libNodes;
  store: FleetStore = fleetStore;
  unsubscribeStore: (() => void) | null = null;
  canvasSyncState: CanvasSyncState | null = null;
  reviewRequestId = 0;
  insightsQueryKey = "";
  sessionEnqueueInFlight = false;
  sessionEnqueueSequence = 0;
  sessionLaunchActionInFlightIds = new Set<string>();
  sessionLaunchReloadRequestedIds = new Set<string>();
  sessionLaunchReloadAttempts = new Map<string, { revision: string; attempts: number }>();
  // Launch ids whose ready-state has already been finalized, so ready launches
  // observed by several snapshots before setState commits stay one-shot.
  sessionLaunchFinalizedIds = new Set<string>();
  sessionSearchTimer?: number;
  sessionSearchRequestId = 0;

  applyingBrowserHistory = false;
  unsubscribeDesktop: (() => void) | undefined;
  unsubscribeSessionOpen: (() => void) | undefined;
  notificationStatuses = new Map<string, string>();
  workspaceMounted = false;
  frequentTracker: FrequentSessionTracker;
  frequentRefreshTimer?: number;

  constructor(props: Props) {
    super(props);
    // Fast Refresh remounts classes with their parent's existing props. Those
    // startup props can name an old session even though navigation updated the
    // live URL. Resolve the route here, on every mount.
    const route = props.restoreWorkspaceRoute
      ? props.browserMode
        ? controlRouteState(window.location.href)
        : initialWorkspaceRoute(window.location.href)
      : {
          view: props.startView,
          sessionId: props.startSessionId,
          projectId: props.startProjectId,
          canvasId: props.startCanvasId,
          settings: props.startSettings,
          workflowRunId: props.startWorkflowRunId,
          procedureRunId: props.startProcedureRunId,
          workflowSection: props.startWorkflowSection,
          workflowId: props.startWorkflowId,
          workflowExtractionId: props.startWorkflowExtractionId,
          workflowTab: props.startWorkflowTab,
          sourceId: props.startSourceId,
          libraryTab: props.startLibraryTab,
          libraryItem: props.startLibraryItem,
        };
    this.C = FLEET_COLORS;
    this.statusMeta = STATUS_META;
    this.toolColor = TOOL_COLORS;
    this.seq = 100;

    this.nodePos = {};
    this.nodeSize = {};
    this.frames = [];
    this.nodes = [];
    this.links = [];
    this.skills = seedSkills();
    this.managedSkills = [];
    this.setups = [];
    this.mcps = seedMcps();
    this.presets = seedPresets();
    this.plugins = seedPlugins();

    this.state = createInitialFleetState(
      route.view,
      route.sessionId,
      route.workflowRunId,
      route.workflowId,
      route.workflowExtractionId,
      route.procedureRunId,
      route.workflowSection,
      route.workflowTab,
    );
    const frequentHistory = readFrequentSessions();
    this.state = {
      ...this.state,
      ...(props.browserMode ? {} : restoreWorkspacePreferences()),
      frequentSessionIds: frequentHistory.orderedIds,
      selectedProject: route.projectId ?? "",
      selectedCanvasId: route.canvasId ?? "",
      settingsSection: route.settings ?? null,
      sourceId: route.sourceId ?? "",
      ...(props.browserMode ? { view: "sessions" as const, settingsSection: null } : {}),
      ...(route.libraryTab ? { libTab: route.libraryTab } : {}),
      ...(route.libraryItem ? { libSel: route.libraryItem, libDetail: route.libraryItem } : {}),
    };
    this.frequentTracker = new FrequentSessionTracker({
      history: frequentHistory,
      context: () => ({
        selectedId: this.state.selectedId,
        selectedIds: this.state.selectedSessionIds,
        viewingSession:
          this.state.view === "sessions" &&
          this.state.detailMode === "session" &&
          !this.state.settingsSection,
        query: this.state.query,
        foreground:
          typeof document !== "undefined" &&
          document.visibilityState === "visible" &&
          document.hasFocus(),
        sessions: this.store.snapshot?.sessions ?? [],
        deletedIds: new Set(
          Object.keys(this.frequentTracker.history.visits).filter((id) =>
            this.store.isSessionDeleted?.(id),
          ),
        ),
      }),
      schedule: (callback, delay) => globalThis.setTimeout(callback, delay) as unknown as number,
      cancel: (timer) => globalThis.clearTimeout(timer),
      publish: (frequentSessionIds) => {
        if (!this.workspaceMounted) return;
        this.setState({ frequentSessionIds });
      },
    });
  }

  routeForCurrentState() {
    return this.props.browserMode
      ? {
          view: "sessions" as const,
          sessionId:
            this.state.detailMode === "session" ? this.state.selectedId || undefined : undefined,
        }
      : routeForState(this.state);
  }

  componentDidMount() {
    this.workspaceMounted = true;
    this.retainWorkingSessions();
    if (typeof document !== "undefined")
      document.addEventListener("visibilitychange", this.onSessionForegroundChange);
    window.addEventListener("blur", this.onSessionForegroundChange);
    if (window.setInterval)
      this.frequentRefreshTimer = window.setInterval(() => this.frequentTracker.refresh(), 60_000);
    void platform.onNavigation(this.onDesktopNavigation).then((unsubscribe) => {
      if (this.workspaceMounted) this.unsubscribeDesktop = unsubscribe;
      else unsubscribe();
    });
    void platform
      .onSessionOpen((id) => {
        this.selectSession(id);
        this.setState({ view: "sessions", settingsSection: null, detailMode: "session" });
      })
      .then((unsubscribe) => {
        if (this.workspaceMounted) this.unsubscribeSessionOpen = unsubscribe;
        else unsubscribe();
      });
    window.addEventListener("focus", this.onWorkspaceFocus);
    if (!this.props.browserMode) {
      window.addEventListener("keydown", this.onKey);
      window.addEventListener("popstate", this.onPopState);
    }
    const currentUrl = window.location.href;
    const canonicalRouteUrl = controlRouteUrl(currentUrl, this.routeForCurrentState());
    if (canonicalRouteUrl !== currentUrl) {
      window.history.replaceState(window.history.state, "", canonicalRouteUrl);
    }
    this.unsubscribeStore = this.store.subscribe(() => this.syncFromStore());
    void this.store
      .loadInitial(this.state.selectedId)
      .then(() => {
        void this.restoreFrequentSessions();
        this.frequentTracker.refresh();
        if (this.state.view === "canvas") {
          return this.store.loadCanvasGraph(this.currentCanvasId());
        }
      })
      .catch(() => undefined);
    // The Library snapshot backs more than the Library view now: the composer's
    // attach picker and the per-session MCP dialog both list `mcps`, and both
    // can be reached without ever opening the Library. Fetch it once on mount so
    // neither surface opens empty; `ensureLibraryLoaded` de-dupes, so the
    // Library view below still gets its own load only when it needs a refresh.
    if (!this.props.browserMode) {
      if (this.state.view === "library") void this.loadLibrary();
      else void this.ensureLibraryLoaded();
    }
    // A session selected by the initial URL does not trigger a selection change.
    // Subscribe before connecting so its pending approvals arrive immediately.
    if (this.state.selectedId) void this.store.seedRuntimeEvents(this.state.selectedId);
    this.store.connect();
    if (this.state.view === "insights") {
      void this.loadInsights().catch(() => undefined);
    }
  }
  getSnapshotBeforeUpdate() {
    const active = typeof document === "undefined" ? null : document.activeElement;
    const id = active?.closest("[data-session-id]")?.getAttribute("data-session-id");
    return active && id ? { active, id } : null;
  }

  componentDidUpdate(
    _prevProps: Props,
    prevState: State,
    focusSnapshot?: { active: Element; id: string } | null,
  ) {
    if (focusSnapshot && !focusSnapshot.active.isConnected) {
      document
        .getElementById(`session-option-${focusSnapshot.id}`)
        ?.querySelector<HTMLButtonElement>("button")
        ?.focus({ preventScroll: true });
    }
    if (this.workspaceMounted) {
      this.retainWorkingSessions();
      this.frequentTracker.sync();
      if (
        this.state.query !== prevState.query ||
        this.state.selectedSessionIds.length !== prevState.selectedSessionIds.length ||
        (this.state.view === "sessions" && prevState.view !== "sessions")
      )
        this.frequentTracker.refresh();
    }
    for (const session of this.currentSessions()) {
      const previous = this.notificationStatuses.get(session.id);
      if (previous && previous !== session.status && ["input", "review"].includes(session.status)) {
        void platform.notifySession(session.id, session.name).catch(() => undefined);
      }
      this.notificationStatuses.set(session.id, session.status);
    }
    saveWorkspaceState(this.state);
    if (sessionComposerConfigurationChanged(prevState, this.state)) {
      writeSessionComposerConfiguration(this.state);
    }

    if (
      this.state.sessionHostFilter !== prevState.sessionHostFilter &&
      this.state.query.trim().length >= 2
    ) {
      this.scheduleSessionSearch(this.state.query);
    }

    if (
      this.state.view === "sessions" &&
      this.state.selectedId &&
      this.state.selectedId !== prevState.selectedId
    ) {
      window.requestAnimationFrame(() => {
        document
          .getElementById(`session-option-${this.state.selectedId}`)
          ?.scrollIntoView({ block: "nearest" });
      });
    }

    const viewRouteChanged = this.state.view !== prevState.view;
    const sessionRouteChanged = this.state.selectedId !== prevState.selectedId;
    const workflowRouteChanged =
      this.state.selectedProject !== prevState.selectedProject ||
      this.state.selectedCanvasId !== prevState.selectedCanvasId ||
      this.state.settingsSection !== prevState.settingsSection ||
      this.state.workflowRunId !== prevState.workflowRunId ||
      this.state.procedureRunId !== prevState.procedureRunId ||
      this.state.workflowSection !== prevState.workflowSection ||
      this.state.workflowId !== prevState.workflowId ||
      this.state.workflowExtractionId !== prevState.workflowExtractionId ||
      this.state.workflowTab !== prevState.workflowTab ||
      this.state.sourceId !== prevState.sourceId ||
      this.state.libTab !== prevState.libTab ||
      this.state.libDetail !== prevState.libDetail;
    if (
      (viewRouteChanged || sessionRouteChanged || workflowRouteChanged) &&
      !this.applyingBrowserHistory
    ) {
      const currentUrl = window.location.href;
      const nextUrl = controlRouteUrl(currentUrl, this.routeForCurrentState());
      if (nextUrl !== currentUrl) {
        if (viewRouteChanged) {
          window.history.pushState(window.history.state, "", nextUrl);
        } else {
          window.history.replaceState(window.history.state, "", nextUrl);
        }
      }
    }

    // Seed the rich timeline from the daemon backfill whenever the selected
    // session changes (manual select, keyboard nav, host open, or the initial
    // default selection applied by syncFromStore). Entering Sessions also needs
    // a backfill when a workflow link targets the already-selected session.
    // SSE only carries new events; live deltas keep appending afterward.
    if (
      this.state.selectedId &&
      (this.state.selectedId !== prevState.selectedId ||
        (this.state.view === "sessions" && prevState.view !== "sessions"))
    ) {
      void this.store.seedRuntimeEvents(this.state.selectedId);
    }

    if (this.state.view === "library" && prevState.view !== "library") {
      void this.loadLibrary();
    }
    if (this.state.settingsSection === "library" && prevState.settingsSection !== "library") {
      void this.ensureLibraryLoaded();
    }
    if (
      this.state.view === "canvas" &&
      (prevState.view !== "canvas" || this.state.selectedCanvasId !== prevState.selectedCanvasId)
    ) {
      void this.store.loadCanvasGraph(this.currentCanvasId()).catch(() => undefined);
    }
    if (
      this.state.view === "projects" &&
      this.state.projectTab === "secrets" &&
      (prevState.view !== "projects" || prevState.projectTab !== "secrets") &&
      !this.store.secretsLoaded
    ) {
      void this.store.loadDeferredSecrets().catch(() => undefined);
    }

    const insightsFiltersChanged =
      this.state.insightsAdapter !== prevState.insightsAdapter ||
      this.state.insightsModel !== prevState.insightsModel ||
      this.state.insightsHostId !== prevState.insightsHostId ||
      this.state.insightsStatus !== prevState.insightsStatus ||
      this.state.insightsWindow !== prevState.insightsWindow;
    if (
      this.state.view === "insights" &&
      (prevState.view !== "insights" || insightsFiltersChanged)
    ) {
      void this.loadInsights().catch(() => undefined);
    } else if (
      this.state.view === "insights" &&
      this.state.insightsSelectedSessionId !== prevState.insightsSelectedSessionId
    ) {
      void this.loadInsightsUsagePage(false).catch(() => undefined);
    }
  }

  componentWillUnmount() {
    this.workspaceMounted = false;
    this.unsubscribeDesktop?.();
    this.unsubscribeSessionOpen?.();
    window.removeEventListener("focus", this.onWorkspaceFocus);
    window.removeEventListener("blur", this.onSessionForegroundChange);
    if (typeof document !== "undefined")
      document.removeEventListener("visibilitychange", this.onSessionForegroundChange);
    if (this.frequentRefreshTimer !== undefined) window.clearInterval(this.frequentRefreshTimer);
    this.frequentTracker.dispose();
    this.store.setRetainedSessionIds?.([]);
    window.removeEventListener("keydown", this.onKey);
    window.removeEventListener("popstate", this.onPopState);
    for (const timer of this.canvasPromptSaveTimers.values()) window.clearTimeout(timer);
    this.canvasPromptSaveTimers.clear();
    if (this.sessionSearchTimer !== undefined) window.clearTimeout(this.sessionSearchTimer);
    this.unsubscribeStore?.();
    this.store.disconnect();
  }

  scheduleSessionSearch(query: string) {
    this.setState({
      query,
      sessionSearchError: "",
      sessionSearchPartial: false,
      sessionSearchFailures: [],
      sessionSearchMatchIds: [],
    });
    if (this.sessionSearchTimer !== undefined) window.clearTimeout(this.sessionSearchTimer);
    const normalized = query.trim();
    if (normalized.length < 2) {
      this.sessionSearchRequestId += 1;
      this.setState({ sessionSearchMatchIds: [], sessionSearchLoading: false });
      return;
    }
    const requestId = ++this.sessionSearchRequestId;
    this.setState({ sessionSearchLoading: true });
    this.sessionSearchTimer = window.setTimeout(() => {
      void api
        .searchSessions(normalized, this.state.sessionHostFilter || undefined)
        .then((result) => {
          if (requestId !== this.sessionSearchRequestId) return;
          for (const session of result.sessions) {
            this.store.applyDelta({ kind: "session_status", session });
          }
          this.setState({
            sessionSearchMatchIds: result.matches.map((match) => match.sessionId),
            sessionSearchLoading: false,
            // A partial result (some hosts unreachable) is NOT an error — a search
            // that reached 3 of 4 machines should show results plus a partial
            // indicator, not an error state. Only the catch() below is a real error.
            sessionSearchError: "",
            sessionSearchPartial: result.partial,
            sessionSearchFailures: result.failures,
          });
        })
        .catch((error) => {
          if (requestId !== this.sessionSearchRequestId) return;
          this.setState({
            sessionSearchMatchIds: [],
            sessionSearchLoading: false,
            sessionSearchError: error instanceof Error ? error.message : String(error),
          });
        });
    }, 180);
  }

  onWorkspaceFocus = () => {
    // A credential approval may have completed in the external browser.
    void this.store
      .load()
      .then(() => this.restoreFrequentSessions())
      .catch(() => undefined);
    this.frequentTracker.refresh();
    // The Library has no live feed; coming back to it re-reads it instead of a Refresh button.
    if (this.state.view === "library" || this.state.settingsSection === "library")
      void this.loadLibrary();
  };

  onSessionForegroundChange = () => {
    this.frequentTracker.sync();
    if (
      typeof document !== "undefined" &&
      document.visibilityState === "visible" &&
      document.hasFocus()
    )
      this.frequentTracker.refresh();
  };

  onSessionListInteraction = () => {
    this.frequentTracker.interact();
  };

  onIntentionalSessionOpen = (id: string) => {
    this.frequentTracker.open(id);
  };

  retainWorkingSessions() {
    this.store.setRetainedSessionIds?.(
      [
        ...this.state.frequentSessionIds,
        ...this.state.selectedSessionIds,
        this.state.selectedId,
      ].filter(Boolean),
    );
  }

  async restoreFrequentSessions() {
    if (!this.workspaceMounted) return;
    try {
      await this.store.hydrateFrequentSessions?.(this.state.frequentSessionIds);
    } catch {
      /* Preserve learned IDs when an owning host is unavailable. */
    }
    if (this.workspaceMounted) this.frequentTracker.refresh();
  }

  onDesktopNavigation = (destination: DesktopNavigation) => {
    if (destination === "new-session") this.newSession();
    else if (destination === "search") this.setState({ paletteOpen: true, paletteQ: "" });
    else if (destination === "settings")
      this.setState((s) => ({ settingsSection: s.settingsSection ?? "general" }));
    else if (
      [
        "sessions",
        "projects",
        "workflows",
        "automations",
        "canvas",
        "fleet",
        "sources",
        "library",
        "insights",
      ].includes(destination)
    )
      this.setState({ view: destination, settingsSection: null });
  };

  onPopState = () => {
    const route = controlRouteState(window.location.href);
    const sessions = this.currentSessions();
    const selectedId = route.sessionId
      ? sessions.some((session) => session.id === route.sessionId)
        ? route.sessionId
        : sessions[0]?.id || route.sessionId
      : sessions[0]?.id || "";
    if (
      route.view === "sessions" &&
      route.sessionId === selectedId &&
      (selectedId !== this.state.selectedId ||
        this.state.view !== "sessions" ||
        this.state.detailMode !== "session")
    )
      this.onIntentionalSessionOpen(selectedId);
    this.applyingBrowserHistory = true;
    this.setState(
      {
        view: route.view,
        selectedProject: route.projectId ?? "",
        selectedCanvasId: route.canvasId ?? "",
        settingsSection: route.settings ?? null,
        selectedId,
        workflowRunId: route.workflowRunId ?? "",
        procedureRunId: route.procedureRunId ?? "",
        workflowSection: route.workflowSection,
        workflowId: route.workflowId ?? "",
        workflowExtractionId: route.workflowExtractionId ?? "",
        workflowTab: route.workflowTab,
        sourceId: route.sourceId ?? "",
        libTab: route.libraryTab ?? this.state.libTab,
        libSel: route.libraryItem ?? null,
        libDetail: route.libraryItem ?? null,
        selectedSessionIds: selectedId ? [selectedId] : [],
        sessionSelectionAnchorId: selectedId,
        detailMode: selectedId ? "session" : this.state.detailMode,
      },
      () => {
        this.applyingBrowserHistory = false;
        const currentUrl = window.location.href;
        const canonicalRouteUrl = controlRouteUrl(currentUrl, this.routeForCurrentState());
        if (canonicalRouteUrl !== currentUrl) {
          window.history.replaceState(window.history.state, "", canonicalRouteUrl);
        }
      },
    );
  };

  syncFromStore() {
    return storeController.syncFromStore(this);
  }

  async loadSessionReview(sessionId: string) {
    return sessionController.loadSessionReview(this, sessionId);
  }

  applyLibrarySnapshot(library: LibrarySnapshotResponse) {
    return storeController.applyLibrarySnapshot(this, library);
  }

  libraryLoadPromise?: Promise<unknown>;

  async ensureLibraryLoaded() {
    return storeController.ensureLibraryLoaded(this);
  }

  async loadLibrary() {
    return storeController.loadLibrary(this);
  }

  async loadInsights() {
    return insightsController.loadInsights(this);
  }

  async loadInsightsUsagePage(append: boolean) {
    return insightsController.loadInsightsUsagePage(this, append);
  }

  currentSessions(): Session[] {
    return storeController.currentSessions(this);
  }

  currentMachines(): Machine[] {
    return storeController.currentMachines(this);
  }

  currentProjects(): Project[] {
    return storeController.currentProjects(this);
  }

  selectedSessionRecord(): SessionRecord | undefined {
    return storeController.selectedSessionRecord(this);
  }

  syncCanvasFromStore() {
    return canvasController.syncCanvasFromStore(this);
  }

  onKey = (e: KeyboardEvent) => {
    handleFleetKeyboardShortcut(e, this.state, {
      togglePalette: () =>
        this.setState((s) => ({ paletteOpen: !s.paletteOpen, paletteQ: "", paletteIndex: 0 })),
      closeOverlays: () =>
        this.setState({
          paletteOpen: false,
          paletteIndex: 0,
          registerOpen: false,
          menu: null,
          canvasSel: null,
          detailId: null,
        }),
      movePalette: (delta) => this.movePalette(delta),
      runPaletteItem: () => this.runPaletteItem(),
      startSession: () => void this.startSession(),
      setView: (view) =>
        view === "sessions"
          ? this.setState({ view, sessionKeyboardRegion: "list" })
          : this.setState({ view }),
      moveSelection: (delta) => this.moveSel(delta),
      newSession: () => this.newSession(),
      openSelectedSession: () => {
        this.setState((s) => ({
          detailMode: "session",
          sessionKeyboardRegion: "terminal",
          sessionFocusRequest: s.sessionFocusRequest + 1,
        }));
        this.loadReviewIfNeeded(this.state.selectedId);
      },
      focusSessionFilter: () => {
        this.setState({ sessionSidepanelCollapsed: false, sessionKeyboardRegion: "list" }, () => {
          window.requestAnimationFrame(() => {
            document.querySelector<HTMLInputElement>("[data-session-filter]")?.focus();
          });
        });
      },
    });
  };

  claimSessionListFocus = () => {
    if (this.state.sessionKeyboardRegion !== "list") {
      this.setState({ sessionKeyboardRegion: "list" });
    }
  };

  claimSessionTerminalFocus = () => {
    if (this.state.sessionKeyboardRegion !== "terminal") {
      this.setState({ sessionKeyboardRegion: "terminal" });
    }
  };

  focusSessionList = () => {
    this.setState({ sessionKeyboardRegion: "list", sessionSidepanelCollapsed: false }, () => {
      window.requestAnimationFrame(() => {
        document.getElementById("sessions-listbox")?.focus();
      });
    });
  };

  orderedIds() {
    return sessionController.orderedIds(this);
  }
  moveSel(d: number) {
    return sessionController.moveSel(this, d);
  }
  selectSession(id: string, shiftKey = false) {
    return sessionController.selectSession(this, id, shiftKey);
  }
  clearMultiSelection() {
    return sessionController.clearMultiSelection(this);
  }
  loadReviewIfNeeded(sessionId: string) {
    return sessionController.loadReviewIfNeeded(this, sessionId);
  }

  async markReviewReviewed(sessionId: string, itemId?: string) {
    return sessionController.markReviewReviewed(this, sessionId, itemId);
  }

  newSession() {
    return sessionController.newSession(this);
  }

  newSessionForProject(projectId: string) {
    return sessionController.newSessionForProject(this, projectId);
  }

  movePalette(delta: number) {
    const items = this.renderVals().paletteItems;
    if (!items.length) return;
    this.setState((state) => ({
      paletteIndex: Math.max(0, Math.min(items.length - 1, state.paletteIndex + delta)),
    }));
  }

  runPaletteItem() {
    const items = this.renderVals().paletteItems;
    const item = items[Math.min(this.state.paletteIndex, Math.max(0, items.length - 1))];
    if (item) item.run();
  }

  deriveName(p: string) {
    return sessionController.deriveName(p);
  }
  runtimeAdapter() {
    return sessionController.runtimeAdapter(this);
  }

  selectedProjectForCompose() {
    return sessionController.selectedProjectForCompose(this);
  }

  selectedContextId(hostId?: string) {
    return sessionController.selectedContextId(this, hostId);
  }

  machineCandidatesForTool(tool: string) {
    return sessionController.machineCandidatesForTool(this, tool);
  }

  canSetupProjectOn(machine: Machine) {
    return sessionController.canSetupProjectOn(machine);
  }

  toolAvailability(tool: string) {
    return sessionController.toolAvailability(this, tool);
  }

  selectedHostId() {
    return sessionController.selectedHostId(this);
  }

  selectedSessionHostId() {
    return sessionController.selectedSessionHostId(this);
  }

  openSessionsForHost(hostId: string) {
    return sessionController.openSessionsForHost(this, hostId);
  }

  async startSession(options?: { throwOnFailure?: boolean }) {
    return sessionController.startSession(this, options);
  }

  async startWtProvisioningSession() {
    return sessionController.startWtProvisioningSession(this);
  }

  async cancelSessionLaunch(operationId: string) {
    return sessionController.cancelSessionLaunch(this, operationId);
  }

  async retrySessionLaunch(operationId: string) {
    return sessionController.retrySessionLaunch(this, operationId);
  }

  async sendFollowUp(sessionId: string, text: string) {
    return sessionController.sendFollowUp(this, sessionId, text);
  }

  async renameSession(sessionId: string, title: string) {
    return sessionController.renameSession(this, sessionId, title);
  }

  async sendBulkFollowUp(sessionIds: string[], text: string) {
    return sessionController.sendBulkFollowUp(this, sessionIds, text);
  }

  async stopBulkSessions(sessionIds: string[]) {
    return sessionController.stopBulkSessions(this, sessionIds);
  }

  async cleanupBulkSessionWorkspaces(
    cleanupTargets: BulkCleanupTarget[],
    disposition: "done" | "discarded",
  ) {
    return sessionController.cleanupBulkSessionWorkspaces(this, cleanupTargets, disposition);
  }

  async deleteBulkSessions(sessionIds: string[]) {
    return sessionController.deleteBulkSessions(this, sessionIds);
  }

  async deleteAndCleanupBulkSessions(sessionIds: string[], cleanupTargets: BulkCleanupTarget[]) {
    return sessionController.deleteAndCleanupBulkSessions(this, sessionIds, cleanupTargets);
  }

  async respondToApproval(
    sessionId: string,
    requestId: string,
    decision: "allow" | "deny",
    note?: string,
    identity?: import("@agent-canvas/shared").ApprovalOccurrence & { actionId: string },
  ) {
    return sessionController.respondToApproval(
      this,
      sessionId,
      requestId,
      decision,
      note,
      identity,
    );
  }

  async respondToUserInput(sessionId: string, requestId: string, text: string) {
    return sessionController.respondToUserInput(this, sessionId, requestId, text);
  }

  async stopSelectedSession(sessionId: string) {
    return sessionController.stopSelectedSession(this, sessionId);
  }

  async setSessionDisposition(sessionId: string, disposition: "done" | "discarded") {
    return sessionController.setSessionDisposition(this, sessionId, disposition);
  }

  async cleanupWorkspaceContext(sessionId: string, contextId: string) {
    return sessionController.cleanupWorkspaceContext(this, sessionId, contextId);
  }

  async cancelWorkspaceCleanup(operationId: string) {
    return sessionController.cancelWorkspaceCleanup(this, operationId);
  }

  async retryWorkspaceCleanup(operationId: string) {
    return sessionController.retryWorkspaceCleanup(this, operationId);
  }

  async restartSession(sessionId: string) {
    return sessionController.restartSession(this, sessionId);
  }

  async updateSessionLibraryOverlay(
    sessionId: string,
    items: LibraryAssetRef[],
    apply: "restart" | "next-start",
  ) {
    return sessionController.updateSessionLibraryOverlay(this, sessionId, items, apply);
  }

  openForkDialog(sessionId: string) {
    return sessionController.openForkDialog(this, sessionId);
  }

  closeForkDialog() {
    return sessionController.closeForkDialog(this);
  }

  openSessionRelocation(sessionId: string) {
    return sessionController.openSessionRelocation(this, sessionId);
  }

  closeSessionRelocation() {
    return sessionController.closeSessionRelocation(this);
  }

  async submitSessionRelocation() {
    return sessionController.submitSessionRelocation(this);
  }

  async retrySessionRelocation(operationId: string) {
    return sessionController.retrySessionRelocation(this, operationId);
  }

  async submitForkSession() {
    return sessionController.submitForkSession(this);
  }

  async startCanvasNodeWithContext(nodeId: string) {
    return canvasController.startCanvasNodeWithContext(this, nodeId);
  }

  async runCanvasNode(nodeId: string) {
    return canvasController.runCanvasNode(this, nodeId);
  }

  async askCanvasAi(nodeId: string, objective: string) {
    return canvasController.askCanvasAi(this, nodeId, objective);
  }

  async runCanvasAgentTask(
    taskId: string,
    providerInstanceId: string,
    runtimeAdapter: RuntimeAdapter,
    launchOptions?: RunCanvasAgentTaskRequest["launchOptions"],
  ) {
    return canvasController.runCanvasAgentTask(
      this,
      taskId,
      providerInstanceId,
      runtimeAdapter,
      launchOptions,
    );
  }

  async loadCanvasAgentTaskReview(taskId: string) {
    return canvasController.loadCanvasAgentTaskReview(this, taskId);
  }

  async acceptCanvasProposal(proposalId: string) {
    return canvasController.acceptCanvasProposal(this, proposalId);
  }

  async rejectCanvasProposal(proposalId: string) {
    return canvasController.rejectCanvasProposal(this, proposalId);
  }

  async createCanvasWorkspace(position?: { x: number; y: number }) {
    return canvasController.createCanvasWorkspace(this, position);
  }

  async addCanvasWorkspaceMember(workspaceFrameId: string, nodeId: string) {
    return canvasController.addCanvasWorkspaceMember(this, workspaceFrameId, nodeId);
  }

  async revealSessionWorktree(sessionId: string) {
    return sessionController.revealSessionWorktree(this, sessionId);
  }

  currentCanvasId() {
    return canvasController.currentCanvasId(this);
  }

  switchCanvas(canvasId: string) {
    return canvasController.switchCanvas(this, canvasId);
  }

  async createCanvas() {
    return canvasController.createCanvas(this);
  }

  openDetail(id: string) {
    this.setState({ detailId: id, canvasSel: { type: "node", id } });
    if (this.nodes.find((node) => node.id === id)?.type === "agent_task") {
      void this.loadCanvasAgentTaskReview(id);
    }
  }
  updateCanvasNodePrompt(id: string, prompt: string) {
    void canvasController.updateCanvasNodePrompt(this, id, prompt);
  }
  updateCanvasPresentationMetadata(id: string, patch: Record<string, unknown>) {
    void canvasController.updateCanvasPresentationMetadata(this, id, patch);
  }
  removeCanvasEdge(edgePresentationId: string) {
    void canvasController.removeCanvasEdge(this, edgePresentationId);
  }
  createCanvasImage(position?: { x: number; y: number }) {
    return canvasController.createCanvasImage(this, position);
  }
  reloadCanvas() {
    return canvasController.reloadCanvas(this);
  }
  openComposerMenu(which: "project" | "host" | "tool", e: any) {
    if (this.state.menu === which) {
      this.setState({ menu: null, comboQ: "" });
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    this.setState({
      menu: which,
      menuRect: { left: rect.left, top: rect.top, width: rect.width, bottom: rect.bottom },
      comboQ: "",
    });
  }

  glyphStyleFor(meta: any, sz?: number) {
    let s = `font-family:${MONO}; font-size:${sz || 12}px; line-height:1; color:${meta.color}; width:14px; display:inline-flex; align-items:center; justify-content:center;`;
    if (meta.anim && !(this.props && this.props.reduceMotion))
      s += " animation:starPulse 1.1s ease-in-out infinite;";
    return s;
  }

  tabStyle(active: boolean) {
    return `display:flex; align-items:center; gap:7px; height:34px; padding:0 4px; background:transparent; border:none; border-bottom:2px solid ${active ? "#ECECEF" : "transparent"}; cursor:pointer; color:${active ? "#ECECEF" : "#6f6f78"}; font-family:${SANS}; font-weight:600; font-size:13px;`;
  }

  openRegisterMachine(address = "") {
    return hostController.openRegisterMachine(this, address);
  }

  openEditMachine(id: string) {
    return hostController.openEditMachine(this, id);
  }

  runSetup(id: string) {
    return hostController.runSetup(this, id);
  }

  runUpdate(id: string) {
    return hostController.runUpdate(this, id);
  }

  openManualPairMachine(id: string) {
    return hostController.openManualPairMachine(this, id);
  }

  async retryMachine(id: string) {
    return hostController.retryMachine(this, id);
  }

  async restartMachineDaemon(id: string) {
    return hostController.restartMachineDaemon(this, id);
  }

  trustPolicy(includeEmptyRoots = false) {
    return hostController.trustPolicy(this, includeEmptyRoots);
  }

  registerRequest() {
    return hostController.registerRequest(this);
  }

  sshSetupRequest() {
    return hostController.sshSetupRequestForState(this);
  }

  actionError(error: unknown) {
    return hostController.actionError(error);
  }

  async testRegisterHost() {
    return hostController.testRegisterHost(this);
  }

  async submitRegisterHost() {
    return hostController.submitRegisterHost(this);
  }

  toggleApMachine(id: string) {
    return projectController.toggleApMachine(this, id);
  }
  setApPath(id: string, v: string) {
    return projectController.setApPath(this, id, v);
  }
  async submitAddProject() {
    return projectController.submitAddProject(this);
  }
  async setupOn(pid: string, mid: string) {
    return projectController.setupOn(this, pid, mid);
  }

  // ---------- secrets ----------
  // Re-render helper that mirrors the canvas interaction state: mutate the
  // secrets model in place, then flush via the `tick` counter.
  bump(extra?: Partial<State>) {
    this.setState((s) => ({ tick: s.tick + 1, ...(extra || {}) }) as Pick<State, keyof State>);
  }

  // ---------- provider instances (profiles) ----------
  openManageProfiles() {
    return providerInstanceController.openManageProfiles(this);
  }
  openAddProfile() {
    return providerInstanceController.openAddProfile(this);
  }
  // Stable identity: Settings → Providers loads the catalog when it mounts.
  loadProviderCatalog = (hostId?: string) => this.store.loadProviderInstances(hostId);
  closeProfilesPanel() {
    return providerInstanceController.closeProfilesPanel(this);
  }
  createProviderInstance(
    request: Parameters<typeof providerInstanceController.createProviderInstance>[1],
  ) {
    return providerInstanceController.createProviderInstance(this, request);
  }
  updateProviderInstance(
    id: string,
    request: Parameters<typeof providerInstanceController.updateProviderInstance>[2],
    hostId?: string,
  ) {
    return providerInstanceController.updateProviderInstance(this, id, request, hostId);
  }
  deleteProviderInstance(id: string, hostId?: string) {
    return providerInstanceController.deleteProviderInstance(this, id, hostId);
  }

  renderVals(): any {
    const v = buildFleetControlRenderModel.call(this);
    return v;
  }

  // ===================== LIBRARY: actions =====================
  setLibTab(t: State["libTab"]) {
    return libraryController.setLibTab(this, t);
  }
  setLibSource(s: State["libSource"]) {
    return libraryController.setLibSource(this, s);
  }
  onLibQuery = (e: any) => libraryController.onLibQuery(this, e);
  openAddToBundle(item: LibraryAssetRef) {
    return libraryController.openAddToBundle(this, item);
  }
  closeAddToBundle() {
    return libraryController.closeAddToBundle(this);
  }
  async addAssetToBundle(presetId: string) {
    return libraryController.addAssetToBundle(this, presetId);
  }
  newBundleWithAsset() {
    return libraryController.newBundleWithAsset(this);
  }
  async applyBundleToHost() {
    return libraryController.applyBundleToHost(this);
  }
  async saveSetupAsBundle(setupId: string) {
    return libraryController.saveSetupAsBundle(this, setupId);
  }
  usePresetInSession(id: string) {
    return libraryController.usePresetInSession(this, id);
  }
  async acknowledgeMcpChanges() {
    return libraryController.acknowledgeMcpChanges(this);
  }
  defaultImportHostId() {
    return libraryController.defaultImportHostId(this);
  }
  openLibDetail(id: string) {
    return libraryController.openLibDetail(this, id);
  }
  closeLibDetail() {
    return libraryController.closeLibDetail(this);
  }
  setLibVersion(v: string) {
    return libraryController.setLibVersion(this, v);
  }
  openLibraryImport() {
    return libraryController.openLibraryImport(this);
  }
  closeLibraryImport() {
    return libraryController.closeLibraryImport(this);
  }
  async takeLibraryUnderManagement() {
    return libraryController.takeLibraryUnderManagement(this);
  }
  openSkillInstall(catalogId: string) {
    return libraryController.openSkillInstall(this, catalogId);
  }
  openSkillImport(catalogId: string) {
    return libraryController.openSkillImport(this, catalogId);
  }
  closeSkillImport() {
    return libraryController.closeSkillImport(this);
  }
  async importSkillToLibrary(catalogId: string) {
    return libraryController.importSkillToLibrary(this, catalogId);
  }
  openCreatePreset() {
    return libraryController.openCreatePreset(this);
  }
  openEditPreset(id: string) {
    return libraryController.openEditPreset(this, id);
  }
  closePresetEditor() {
    return libraryController.closePresetEditor(this);
  }
  togglePresetItem(kind: "skill" | "mcp", id: string) {
    return libraryController.togglePresetItem(this, kind, id);
  }
  async submitPreset() {
    return libraryController.submitPreset(this);
  }
  async deletePreset() {
    return libraryController.deletePreset(this);
  }
  openPresetSetup(id: string) {
    return libraryController.openPresetSetup(this, id);
  }
  closePresetSetup() {
    return libraryController.closePresetSetup(this);
  }
  async previewPresetSetup() {
    return libraryController.previewPresetSetup(this);
  }
  async savePresetSetup() {
    return libraryController.savePresetSetup(this);
  }
  async openSetupApply(id: string) {
    return libraryController.openSetupApply(this, id);
  }
  closeSetupApply() {
    return libraryController.closeSetupApply(this);
  }
  async applySavedSetup() {
    return libraryController.applySavedSetup(this);
  }
  closeSkillInstall() {
    return libraryController.closeSkillInstall(this);
  }
  async makeSkillAvailable(catalogId: string) {
    return libraryController.makeSkillAvailable(this, catalogId);
  }
  useSkillInSession(catalogId: string) {
    return libraryController.useSkillInSession(this, catalogId);
  }
  // Nodes the library can actually reach right now (skip offline / not-yet-set-up).
  liveSyncable() {
    return libraryController.liveSyncable(this);
  }
  async syncSkill(id: string) {
    return libraryController.syncSkill(this, id);
  }
  async installSkillNode(id: string, node: string) {
    return libraryController.installSkillNode(this, id, node);
  }
  async pullSkillUpdate(id: string) {
    return libraryController.pullSkillUpdate(this, id);
  }
  async translateSkill(id: string, h: Harness) {
    return libraryController.translateSkill(this, id, h);
  }
  async promoteSkillTranslation(id: string) {
    return libraryController.promoteSkillTranslation(this, id);
  }
  async syncSkillTranslationLink(id: string) {
    return libraryController.syncSkillTranslationLink(this, id);
  }
  promoteVersion(id: string, ver: string) {
    return libraryController.promoteVersion(this, id, ver);
  }
  async syncMcp(id: string) {
    return libraryController.syncMcp(this, id);
  }
  async installMcpNode(id: string, node: string) {
    return libraryController.installMcpNode(this, id, node);
  }
  async restartMcp(id: string) {
    return libraryController.restartMcp(this, id);
  }
  openCreateMcp() {
    return libraryController.openCreateMcp(this);
  }
  openEditMcp(id: string) {
    return libraryController.openEditMcp(this, id);
  }
  closeMcpEditor() {
    return libraryController.closeMcpEditor(this);
  }
  async submitMcpEditor() {
    return libraryController.submitMcpEditor(this);
  }
  async deleteEditingMcp() {
    return libraryController.deleteEditingMcp(this);
  }
  async scanMcps() {
    return libraryController.scanMcps(this);
  }
  async activateMcp(
    id: string,
    harness: Harness,
    scope: "global" | "project" = "global",
    projectPath?: string,
  ) {
    return libraryController.activateMcp(this, id, harness, scope, projectPath);
  }
  async yankMcpActivation(id: string) {
    return libraryController.yankMcpActivation(this, id);
  }
  async toggleMcpActivation(id: string, enabled: boolean) {
    return libraryController.toggleMcpActivation(this, id, enabled);
  }
  unbundlePlugin(id: string) {
    return libraryController.unbundleLibraryPlugin(this, id);
  }

  // ===================== LIBRARY: view model =====================
  buildLib(st: State): any {
    return libraryController.buildLib(this, st);
  }

  render() {
    const v = this.renderVals();
    if (this.props.browserMode)
      return (
        <StatusCenterProvider>
          <SessionProfileScope key={`${v.sel?.hostId}:${v.sel?.id}`} session={v.sel}>
            <BrowserFleetFrame controller={this} v={v} />
          </SessionProfileScope>
        </StatusCenterProvider>
      );
    return (
      <StatusCenterProvider>
        <SessionProfileScope key={`${v.sel?.hostId}:${v.sel?.id}`} session={v.sel}>
          <MaestroConversationShell onOpen={v.go.root}>
            {renderFleetControlFrame(this, v)}
          </MaestroConversationShell>
        </SessionProfileScope>
      </StatusCenterProvider>
    );
  }
}
