import type { WorkflowTab } from "./workflow-tabs";
import type { LibraryTab } from "./library-tabs";
import type { SettingsSectionId } from "./settings-sections";
import type {
  AskCanvasAiResponse,
  FleetFailure,
  LibraryCompositionPreview,
  LibraryAssetRef,
  LiveContextCapabilityRequest,
  SessionLibraryOverlay,
  RuntimeAdapter,
  SessionReviewResponse,
  SessionStatus,
  StartSessionRequest,
} from "@agent-canvas/shared";
import type { CanvasSelection } from "./canvas-types";

export type {
  CanvasContentFamily,
  CanvasNode,
  CanvasSelection,
  Frame,
  Link,
  Mention,
} from "./canvas-types";
export type { Dep, Line, Machine, Project, Session, Status } from "./fleet-entity-types";

export type ComposerSourceCanvas = NonNullable<StartSessionRequest["sourceCanvas"]> & {
  prompt: string;
  warnings: string[];
  contextPackageId?: string;
};

/**
 * Immutable composer metadata captured when the daemon accepts a launch.
 * Runtime progress remains authoritative in FleetStore.sessionLaunches; this
 * record keeps the human-selected routing context stable while the next draft
 * is edited independently.
 */
export type SessionComposerLaunch = Readonly<{
  operationId: string;
  idempotencyKey: string;
  /** Monotonic click order, independent of HTTP response order. */
  submissionSequence: number;
  hostId: string;
  hostLabel: string;
  projectId: string;
  projectLabel: string;
  contextId?: string;
  prompt: string;
}>;

export type SessionLaunchAutoFocus = Readonly<{
  operationId: string;
  composerSignature: string;
}>;

export interface Props {
  browserMode?: boolean;
  /** Read the current workspace route on each mount, including Fast Refresh. */
  restoreWorkspaceRoute?: boolean;
  startView?: State["view"];
  startSessionId?: string;
  startProjectId?: string;
  startCanvasId?: string;
  startSettings?: SettingsSectionId;
  startWorkflowRunId?: string;
  startProcedureRunId?: string;
  startWorkflowSection?: "procedures";
  startWorkflowId?: string;
  startWorkflowExtractionId?: string;
  startWorkflowTab?: WorkflowTab;
  startSourceId?: string;
  startLibraryTab?: LibraryTab;
  startLibraryItem?: string;
  reduceMotion?: boolean;
}

export interface State {
  view:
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
  selectedId: string;
  automationHeartbeatSessionId?: string;
  /** Route-owned selection for authored workflow runs. */
  workflowRunId: string;
  /** Route-owned selection for PR-readiness procedures under Workflows. */
  procedureRunId: string;
  workflowSection?: "procedures";
  /** Route-owned selection for the standalone workflow editor. */
  workflowId: string;
  /** Route-owned selection for a durable workflow extraction job. */
  workflowExtractionId: string;
  workflowTab?: WorkflowTab;
  /** Route-owned: the source open in Sources. */
  sourceId: string;
  selectedSessionIds: string[];
  sessionSelectionAnchorId: string;
  sessionExpandedGroups: Record<string, boolean>;
  /** Project names pinned to the top of the session list; persisted per-browser. */
  pinnedProjects: string[];
  /** Stable learned working set, persisted locally independently of fleet data. */
  frequentSessionIds: string[];
  bulkSessionNotice: { tone: "success" | "warning"; text: string } | null;
  sessionKeyboardRegion: "list" | "terminal";
  /**
   * Monotonic focus request. Bumped whenever the user asks to enter the session
   * body (Enter / "open session"). It is a counter rather than a boolean because
   * the region is often ALREADY "terminal" — clicking the session chrome blurs
   * the terminal without changing it — and a flag that never changes re-runs no
   * effect, which is what made Enter a dead key.
   */
  sessionFocusRequest: number;
  sessionSidepanelCollapsed: boolean;
  detailMode: "session" | "compose";
  query: string;
  sessionSearchMatchIds: string[];
  sessionSearchLoading: boolean;
  sessionSearchError: string;
  /** A partial search result (some hosts unreachable) is NOT an error — kept separate from sessionSearchError. */
  sessionSearchPartial: boolean;
  sessionSearchFailures: FleetFailure[];
  sessionHostFilter: string;
  cPrompt: string;
  cInitialInput?: import("@agent-canvas/shared").StructuredTurnInput;
  cInitialDraftId?: string;
  cProject: string;
  cContextId: string;
  cHost: string;
  cWorktree: boolean;
  cTool: string;
  // The provider INSTANCE (profile / harness / transport) the next session
  // starts on — one of the enabled `ProviderInstanceRecord` ids. Empty means
  // "use the default instance for the current tool's kind"
  // (`defaultInstanceIdForDriver`), preserving unchanged behavior until the user
  // explicitly picks a profile. `cTool` stays in sync with the picked instance's
  // kind so the existing availability / toggle / accent logic keeps working.
  cProviderInstanceId: string;
  cRuntimeMode: import("@agent-canvas/shared").SessionRuntimeMode;
  cClaudeChrome: boolean;
  cLibraryOverlay: SessionLibraryOverlay | null;
  cLiveSources: LiveContextCapabilityRequest[];
  cSourceCanvas: ComposerSourceCanvas | null;
  canvasComposeLoading: boolean;
  canvasComposeError: string;
  canvasAskAiNodeId: string;
  canvasAskAiLoading: boolean;
  canvasAskAiError: string;
  canvasAskAiObjective: string;
  canvasAskAiReview: AskCanvasAiResponse | null;
  canvasProposalBusyId: string;
  canvasRunLoadingId: string;
  canvasRunError: string;
  canvasSaveError: string;
  canvasSaveErrorCanvasId: string;
  canvasPromptSaving: boolean;
  sessionStartError: string;
  /** True only while POST /api/session-launches itself is unresolved. */
  sessionStartSubmitting: boolean;
  /** Accepted launches owned by this composer instance, in acceptance order. */
  sessionLaunchOperations: SessionComposerLaunch[];
  /** Per-operation retry/cancel requests currently awaiting HTTP responses. */
  sessionLaunchActionPendingIds: string[];
  /** Transport/action failures keyed by operation id. */
  sessionLaunchActionErrors: Record<string, string>;
  /** Latest accepted launch that may auto-focus if its fresh draft stays untouched. */
  sessionLaunchAutoFocus: SessionLaunchAutoFocus | null;
  menu: "project" | "host" | "tool" | null;
  menuRect: { left: number; top: number; width: number; bottom?: number } | null;
  comboQ: string;
  paletteOpen: boolean;
  paletteQ: string;
  paletteIndex: number;
  registerOpen: boolean;
  editHostId: string;
  setupHostId: string;
  updateHostId: string;
  manualPairHostId: string;
  rAuth: "key" | "pw";
  rAddress: string;
  rSshPort: string;
  rDaemonPort: string;
  rInstallDir: string;
  rUser: string;
  rSecret: string;
  rSecretVisible: boolean;
  rPairingToken: string;
  rApprovedRoots: string;
  /** The machine being edited is this controller's own host. */
  rIsLocalHost: boolean;
  rAllowClaude: boolean;
  rAllowCodex: boolean;
  rAllowSourcePublic: boolean;
  rAllowSourceInternal: boolean;
  rAllowSourceConfidential: boolean;
  rAllowSourceRestricted: boolean;
  rTerminalPermission: boolean;
  rReadOnly: boolean;
  rTest: string;
  registerBusy: "" | "test" | "submit";
  libTab: LibraryTab;
  /** The item last open on each Library tab, restored when you come back to it. */
  libItemByTab: Partial<Record<LibraryTab, string>>;
  libPluginsOpen: boolean;
  /** The asset whose "Add to bundle…" picker is open. */
  libAddToBundle: LibraryAssetRef | null;
  /** A one-line result for Library-wide actions such as restarting sessions. */
  libraryNotice: string;
  mcpProjectDialogOpen: boolean;
  mcpProjectHarness: "claude" | "codex";
  libSource: "all" | "github" | "local" | "marketplace";
  libHarness: "all" | "claude" | "codex";
  libHost: string;
  libScope: "all" | "global" | "project";
  libStatus: "all" | "attention" | "unmanaged";
  libQuery: string;
  libSel: string | null;
  libDetail: string | null;
  libVersion: string | null;
  skillInstallOpen: boolean;
  skillInstallSourceVariantId: string;
  skillInstallHostId: string;
  skillInstallHarness: "claude" | "codex";
  skillInstallScope: "global" | "project";
  skillInstallProjectPath: string;
  skillInstallOverwrite: boolean;
  skillInstallBusy: boolean;
  skillInstallError: string;
  skillImportOpen: boolean;
  skillImportSourceVariantId: string;
  skillImportReplace: boolean;
  skillImportRemoveSource: boolean;
  skillImportBusy: boolean;
  skillImportError: string;
  presetEditorOpen: boolean;
  presetEditingId: string;
  presetName: string;
  presetDesc: string;
  presetColor: string;
  presetSkillIds: string[];
  presetMcpIds: string[];
  presetTargetHarness: "any" | "claude" | "codex";
  presetTargetScope: "any" | "global" | "project";
  presetBusy: boolean;
  presetError: string;
  setupComposerOpen: boolean;
  setupPresetId: string;
  setupName: string;
  setupItems: LibraryAssetRef[];
  librarySetupHostId: string;
  setupHarness: "claude" | "codex";
  setupScope: "global" | "project";
  setupProjectPath: string;
  setupPreview: LibraryCompositionPreview | null;
  setupBusy: boolean;
  setupError: string;
  setupApplyId: string;
  setupApplyPreview: LibraryCompositionPreview | null;
  setupApplyOverwrite: boolean;
  setupApplyBusy: boolean;
  setupApplyError: string;
  insightsAdapter: "all" | RuntimeAdapter;
  insightsModel: "all" | string;
  insightsHostId: "all" | string;
  insightsStatus: "all" | SessionStatus;
  insightsWindow: "all" | "24h" | "7d" | "30d";
  insightsSelectedSessionId: string;
  mcpEditorOpen: boolean;
  mcpEditorMode: "create" | "edit";
  mcpEditingId: string;
  mcpName: string;
  mcpScope: "global" | "project";
  mcpHarnessClaude: boolean;
  mcpHarnessCodex: boolean;
  mcpTransport: "stdio" | "http" | "sse";
  mcpCommand: string;
  mcpUrl: string;
  mcpArgs: string;
  mcpEnv: string;
  mcpHeaders: string;
  mcpSecretReferences: Record<string, import("@agent-canvas/shared").SecretReference>;
  mcpDefinitionOriginal: import("@agent-canvas/shared").LibraryMcpDefinition | null;
  mcpTemplateError: string;
  /** Replace a definition the form can't represent with the form's values. */
  mcpTemplateReplace: boolean;
  mcpProjectPath: string;
  mcpDeployProjectId: string;
  mcpDeleteConfirm: boolean;
  mcpBusy: boolean;
  mcpError: string;
  selectedProject: string;
  projectTab: "overview" | "secrets";
  // Providers/Profiles management modal (settings cards + 3-step add wizard).
  // `providersPanelAdding` opens it directly into the add wizard (the composer's
  // "＋ Add profile" entry) vs the card list ("Manage profiles").
  providersAdding: boolean;
  /** The open Settings page section; null while a workspace view is showing. */
  settingsSection: SettingsSectionId | null;
  addProjectOpen: boolean;
  apName: string;
  apSrc: "git" | "local";
  apRepo: string;
  apSel: Record<string, boolean>;
  apPaths: Record<string, string>;
  apBusy: boolean;
  apError: string;
  projectSetupError: string;
  projectSetupBusy: Record<string, boolean>;
  fleetActionErrors: Record<string, string>;
  tick: number;
  // Canvas "Advanced" mode. Off by default (approachable): plain single connect
  // handle, no in/out counters, no port-semantics legend. On: exposes the
  // green/blue semantic ports, connection counters and the context legend.
  canvasAdvanced: boolean;
  selectedCanvasId: string;
  canvasSel: CanvasSelection;
  detailId: string | null;
  reviewSessionId: string | null;
  reviewLoading: boolean;
  reviewError: string | null;
  review: SessionReviewResponse | null;
  forkSessionId: string;
  forkPrompt: string;
  forkBusy: boolean;
  forkError: string;
  relocationSessionId: string;
  relocationTargetHostId: string;
  relocationTargetWorkspacePath: string;
  relocationBusy: boolean;
  relocationError: string;
  libraryLoading: boolean;
  libraryError: string;
  libraryImportOpen: boolean;
  libraryImportBusy: boolean;
  libraryImportError: string;
  libraryImportMessage: string;
  libraryImportHostId: string;
  libraryImportHarness: "all" | "claude" | "codex";
  libraryImportScope: "all" | "global" | "project";
  libraryImportProjectPath: string;
  libraryImportSkills: boolean;
  libraryImportMcps: boolean;
  libraryImportRemoveSources: boolean;
}

/**
 * Structural shape of `FleetControl.setState` (React's own generic
 * `Component.setState`), reused across the fleet-control controller-method
 * modules so their `controller`/`this` interfaces stay assignable from the
 * real `FleetControl` instance without re-deriving this signature per file.
 * Only the subset of React's overload the controller modules actually use
 * (partial-patch updates, no bare full-`State` replace) is exposed.
 */
export type SetFleetState = <K extends keyof State>(
  update: Pick<State, K> | ((state: State) => Pick<State, K> | null) | null,
  callback?: () => void,
) => void;
