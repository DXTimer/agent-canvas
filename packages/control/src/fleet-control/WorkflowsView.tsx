import { WorkspaceInspector } from "./WorkspaceInspector";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Token } from "@astryxdesign/core/Token";
import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { useHostHumanActions } from "./host-human-actions-context";
import { lastRunLabel, type WorkflowTab } from "./workflow-tabs";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Bot, Play, RotateCcw, Sparkles } from "lucide-react";
import type {
  FilesystemContextRecord,
  ProviderInstanceRecord,
  SessionRecord,
  StandaloneWorkflowResponse,
  StartSelectedWorkflowAuthoringRequest,
  StartWorkflowEvaluationRequest,
  WorkflowAuthoringStep,
  WorkflowAuthoredDraft,
  WorkflowDataBinding,
  WorkflowDraftMutationRecord,
  WorkflowDraftMutation,
  WorkflowExecutableDocument,
  WorkflowAuthoredExecutableDocument,
  WorkflowExecutionRun,
  WorkflowLatestRunSummary,
  WorkflowEvaluationCase,
  WorkflowEvaluationComparison,
  WorkflowEvaluationComparisonResponse,
  WorkflowEvaluationContextRevisionResponse,
  WorkflowEvaluationJob,
  WorkflowEvaluationMode,
  WorkflowExecutionProfile,
  ProviderCatalog,
  WorkflowImprovementProposal,
  WorkflowImprovementSourceSelection,
  WorkflowImprovementSourceSnapshot,
  WorkflowRecord,
  WorkflowAuthoringProposal,
  WorkflowVersion,
  WorkflowVersionSelection,
  WorkflowRuntimeStep,
} from "@agent-canvas/shared";
import {
  canonicalWorkflowJson,
  isWorkflowExecutionDraft,
  workflowCanonicalDigest,
  workflowDependencyEdgeId,
  workflowV5GraphProjection,
} from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { Layout, LayoutContent, LayoutHeader } from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { startSession } from "../data/client";
import { workflowApi } from "../data/client-workflows";
import { WorkflowAuthoringWorkspace } from "./WorkflowAuthoringWorkspace";
import { WorkflowHandlersPanel, WorkflowReadinessPanel } from "./WorkflowHandlersPanel";
import { jsonRequest, jsonRequestStatus } from "../data/client-request";
import { executionProfileRequest } from "./workflow-execution-profile";
import {
  WorkflowEvaluationPanel,
  workflowEvaluationCaseForKey,
  workflowEvaluationCaseKey,
  type WorkflowEvaluationExecutionOption,
  type WorkflowEvaluationReplayOption,
} from "./WorkflowEvaluationPanel";
import { WorkflowAttentionPanel } from "./WorkflowAttentionPanel";
import { WorkflowBrowserCaptureAuthoringPanel } from "./WorkflowBrowserCaptureAuthoringPanel";
import { WorkflowBranchJoinAuthoringPanel } from "./WorkflowBranchJoinAuthoringPanel";
import { WorkflowControlAuthoringPanel } from "./WorkflowControlAuthoringPanel";
import { WorkflowControlStepInspector } from "./WorkflowControlStepInspector";
import { WorkflowPrimitivesInspector } from "./WorkflowPrimitivesInspector";
import { WorkflowPrimitivesAuthoringPanel } from "./WorkflowPrimitivesAuthoringPanel";
import type { WorkflowExecutableStepV4 } from "../../../shared/src/workflow-branch-join-contract";
import {
  createWorkflowTypedDataBinding,
  workflowBindingCompatibleInputs,
  workflowControlStepAuthoringMutations,
} from "./workflow-control-authoring-model";
import {
  WorkflowEvaluationComparisonPanel,
  type WorkflowComparisonRunOption,
} from "./WorkflowEvaluationComparisonPanel";
import { WorkflowExtractionPanel } from "./WorkflowExtractionPanel";
import {
  WorkflowGraphEditor,
  type WorkflowGraphCallbacks,
  type WorkflowGraphEdge,
  type WorkflowGraphNode,
  type WorkflowGraphSelection,
} from "./WorkflowGraphEditor";
import {
  WorkflowImprovementProposalPanel,
  WorkflowImprovementSourceSelector,
  type WorkflowImprovementSourceOption,
} from "./WorkflowImprovementPanels";
import { WorkflowStepInspector } from "./WorkflowStepInspector";
import {
  isWorkflowControlStep,
  workflowControlStepSummary,
} from "./workflow-control-step-presentation";
import { WorkflowRunsView } from "./WorkflowRunsView";
import {
  WorkflowExternalStartNodePicker,
  WorkflowExternalTriggersPanel,
} from "./WorkflowExternalTriggersPanel";
import {
  readWorkflowAuthoringTargetPreference,
  resolveWorkflowAuthoringTarget,
} from "./workflow-authoring-target";

type WorkflowSurface = WorkflowTab;

export type WorkflowBindingConnectorSelection = {
  selectionKey: string;
  workflowInputId: string;
  workflowInputPortId: string;
  outputId: string;
  targetId: string;
  inputId: string;
};

const emptyWorkflowBindingConnectorSelection = (
  selectionKey = "",
): WorkflowBindingConnectorSelection => ({
  selectionKey,
  workflowInputId: "",
  workflowInputPortId: "",
  outputId: "",
  targetId: "",
  inputId: "",
});

export function workflowBindingConnectorSelectionForKey(
  selection: WorkflowBindingConnectorSelection,
  selectionKey: string,
) {
  return selection.selectionKey === selectionKey
    ? selection
    : emptyWorkflowBindingConnectorSelection(selectionKey);
}

export function updateWorkflowBindingConnectorSelection(
  selection: WorkflowBindingConnectorSelection,
  selectionKey: string,
  patch: Partial<Omit<WorkflowBindingConnectorSelection, "selectionKey">>,
) {
  return {
    ...workflowBindingConnectorSelectionForKey(selection, selectionKey),
    ...patch,
    selectionKey,
  };
}

export function workflowBindingConnectorActionState(selection: WorkflowBindingConnectorSelection) {
  return {
    canConnectTypedData: Boolean(selection.outputId && selection.targetId && selection.inputId),
    canConnectWorkflowInput: Boolean(selection.workflowInputId && selection.workflowInputPortId),
  };
}

export function workflowDetailLoadProjection(response: StandaloneWorkflowResponse): {
  draft: WorkflowAuthoredDraft;
  draftMutations: WorkflowDraftMutationRecord[];
  versions: WorkflowVersion[];
  versionSelections: WorkflowVersionSelection[];
  activeVersion: number | undefined;
  activeDigest: string | undefined;
  activeSourceDigest: string | undefined;
  activeExecutable: WorkflowAuthoredExecutableDocument | undefined;
  mutationError: string;
  conflictedMutations: WorkflowDraftMutation[] | undefined;
  loadError: string;
} {
  const active = response.versions.find(
    (version) => version.version === response.workflow.activeVersion,
  );
  return {
    draft: response.draft,
    draftMutations: [],
    versions: response.versions,
    versionSelections: response.selections,
    activeVersion: response.workflow.activeVersion,
    activeDigest: active?.digest,
    activeSourceDigest: response.activeSource
      ? workflowCanonicalDigest(response.activeSource)
      : active?.digest,
    activeExecutable: active?.executable,
    mutationError: "",
    conflictedMutations: undefined,
    loadError: "",
  };
}

export function workflowActivationState(
  draft: WorkflowAuthoredDraft | undefined,
  saving: boolean,
  hasUnpublishedChanges: boolean,
  runtimeEnabled?: boolean,
) {
  return {
    disabled: !draft || saving || (!hasUnpublishedChanges && runtimeEnabled !== false),
    reason: undefined,
  };
}

export function workflowActivationTarget(
  draft: WorkflowAuthoredDraft | undefined,
): WorkflowAuthoredDraft | undefined {
  return draft;
}

type GraphDraft = { nodes: WorkflowGraphNode[]; edges: WorkflowGraphEdge[] };

export type ComparisonRequestToken = { scope: string; sequence: number };

export function comparisonScopeKey(workflowId?: string, proposalId?: string) {
  return JSON.stringify([workflowId ?? null, proposalId ?? null]);
}

function evaluationContextRevisionKey(hostId: string, contextId: string) {
  return JSON.stringify([hostId, contextId]);
}

function evaluationContextRevisionReason(
  response: WorkflowEvaluationContextRevisionResponse | undefined,
) {
  if (!response) return "The trusted context revision is unavailable.";
  if (response.eligible) return `Pinned revision ${response.contextRevisionId}.`;
  switch (response.reason) {
    case "host_unavailable":
      return "This context is not available on the local daemon.";
    case "context_unavailable":
      return "The selected context is unavailable.";
    case "context_not_repository":
      return "The selected context is not a Git repository.";
    case "context_dirty":
      return "The selected context has uncommitted changes and cannot be pinned exactly.";
    case "revision_unavailable":
      return "The selected context does not expose an immutable Git revision.";
  }
}

export function createComparisonRequestFence() {
  let activeScope = comparisonScopeKey();
  let sequence = 0;
  return {
    invalidate(scope: string) {
      activeScope = scope;
      sequence += 1;
    },
    begin(scope: string): ComparisonRequestToken {
      return { scope, sequence: ++sequence };
    },
    isCurrent(token: ComparisonRequestToken) {
      return token.scope === activeScope && token.sequence === sequence;
    },
  };
}

export type WorkflowsViewProps = {
  approvalStore?: import("../data/store").FleetStore;
  workflowRunId?: string;
  workflowId?: string;
  workflowExtractionId?: string;
  contexts: readonly FilesystemContextRecord[];
  providerInstances: readonly ProviderInstanceRecord[];
  sessions: readonly SessionRecord[];
  onSelectWorkflow: (workflowId: string | undefined) => void;
  onSelectWorkflowExtraction: (extractionId: string | undefined) => void;
  onSelectWorkflowRun: (runId: string | undefined) => void;
  onOpenSession?: (sessionId: string) => void;
  workflowTab?: WorkflowTab;
  onSelectWorkflowTab?: (tab: WorkflowTab | undefined) => void;
};

function errorText(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason);
}

function draftMutationSummary(record: WorkflowDraftMutationRecord) {
  return record.changes
    .map((change) => (change.type === "undo" ? `undo #${change.mutationSequence}` : change.type))
    .join(", ");
}

/** Unknown step kinds remain explicit until their runtime and editor controls ship. */
function graphStepSummary(step: WorkflowRuntimeStep) {
  switch (step.kind) {
    case "branch":
      return `${step.outcomes.length} explicit branch outcomes`;
    case "agent":
      return step.objective;
    case "decision":
      return step.question;
    case "action":
      return `${step.capability.capabilityId}@${step.capability.version}`;
    case "script":
      return `${step.environment.id}@${step.environment.version} · ${step.script.kind === "asset" ? step.script.reference.id : `generated input ${step.script.inputId}`}`;
    case "event_loop":
      return `${step.handlers.length} persistent event handlers`;
    default:
      return workflowControlStepSummary(step as Parameters<typeof workflowControlStepSummary>[0]);
  }
}

export function graphFromDraft(
  draft: Pick<WorkflowAuthoredDraft, "executable" | "layout">,
  preparation?: import("@agent-canvas/shared").WorkflowPreparationCheck[],
): GraphDraft {
  const positions = new Map(draft.layout.steps.map((item) => [item.stepId, item]));
  const nodes = draft.executable.steps.map((step, index) => ({
    id: step.id,
    title: step.title,
    kind: step.kind,
    summary: graphStepSummary(step),
    ...(step.kind === "event_loop" && preparation?.length
      ? {
          setupState: preparation.some((check) => check.status === "blocked")
            ? ("blocked" as const)
            : ("ready" as const),
        }
      : {}),
    position: positions.get(step.id) ?? {
      x: 80 + (index % 3) * 320,
      y: 80 + Math.floor(index / 3) * 180,
    },
  }));
  const bindings = draft.executable.dataBindings.flatMap((binding) => {
    if (binding.source.kind !== "step_output" || binding.target.kind !== "step_input") return [];
    return [
      {
        id: `binding:${binding.id}`,
        sourceId: binding.source.stepId,
        targetId: binding.target.stepId,
        label: `${binding.source.outputId} → ${binding.target.inputId}`,
        kind: "binding" as const,
      },
    ];
  });
  const boundStepPairs = new Set(bindings.map((edge) => `${edge.sourceId}\u0000${edge.targetId}`));
  const dependencies = draft.executable.steps.flatMap((step) =>
    step.dependsOn.flatMap((dependency) => {
      const sourceId = typeof dependency === "string" ? dependency : dependency.stepId;
      return boundStepPairs.has(`${sourceId}\u0000${step.id}`)
        ? []
        : [
            {
              id: workflowDependencyEdgeId(sourceId, step.id),
              sourceId,
              targetId: step.id,
              label: "depends on",
              kind: "dependency" as const,
            },
          ];
    }),
  );
  return { nodes, edges: [...dependencies, ...bindings] };
}

/** A binding reconnect is an atomic replace that preserves its durable identity. */
export function typedBindingReconnectMutations(
  current: WorkflowDataBinding,
  replacement: WorkflowDataBinding,
): WorkflowDraftMutation[] {
  return [
    { type: "disconnect_binding", bindingId: current.id },
    { type: "connect_binding", binding: { ...replacement, id: current.id } },
  ];
}

export function defaultAgentStep(
  id: string,
  profile: Pick<WorkflowExecutionProfile, "id" | "version">,
  title = "New agent step",
): Extract<WorkflowAuthoringStep, { kind: "agent" }> {
  return {
    id,
    kind: "agent",
    title,
    objective: "Produce a structured result for the next workflow step.",
    dependsOn: [],
    dependencyJoin: "all",
    inputPorts: [],
    outputPorts: [],
    execution: {
      profileId: profile.id,
      profile: { id: profile.id, version: profile.version },
      context: { kind: "run_default" },
      capabilityReferences: [],
      skillReferences: [],
      mcpReferences: [],
      authority: { mode: "read_only" },
      limits: { timeoutMs: 900_000 },
      resultContract: {
        acceptance: "accept_valid_report",
        outputSchema: { type: "object" },
      },
    },
  };
}

export function defaultDecisionStep(
  id: string,
  title = "New decision step",
): Extract<WorkflowAuthoringStep, { kind: "decision" }> {
  return {
    id,
    kind: "decision",
    title,
    question: "Choose how this workflow should continue.",
    dependsOn: [],
    dependencyJoin: "all",
    inputSchema: { type: "object" },
    inputPorts: [],
    outputPorts: [],
    outcomes: [
      { id: "approve", label: "Approve", response: "approve", runOutcome: "continue" },
      { id: "deny", label: "Deny", response: "deny", runOutcome: "fail" },
      { id: "cancel", label: "Cancel", response: "cancel", runOutcome: "cancel" },
    ],
  };
}

function summaryWorkflow(
  profile: Pick<WorkflowExecutionProfile, "id" | "version">,
): WorkflowExecutableDocument {
  const objectSchema = { type: "object" };
  const stringSchema = { type: "string" };
  const draftResultSchema = {
    type: "object",
    properties: { draft: objectSchema },
    required: ["draft"],
    additionalProperties: false,
  };
  const markdownResultSchema = {
    type: "object",
    properties: { markdown: stringSchema },
    required: ["markdown"],
    additionalProperties: false,
  };
  const draftStep = defaultAgentStep("draft-summary", profile, "Draft structured summary");
  const renderStep = defaultAgentStep("render-markdown", profile, "Render Markdown summary");
  return {
    documentSchemaVersion: 1,
    title: "Prepare a change summary",
    description:
      "Summarize a read-only local commit range, pause for editorial direction, then produce Markdown.",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [
      {
        id: "repositoryPath",
        title: "Repository path",
        schema: stringSchema,
        required: true,
      },
      { id: "commitRange", title: "Commit range", schema: stringSchema, required: true },
    ],
    outputs: [{ id: "summaryMarkdown", title: "Summary", schema: stringSchema, required: true }],
    steps: [
      {
        ...draftStep,
        objective:
          "Read repositoryPath at exactly commitRange without modifying files. Return the structured change summary as outputs.draft.",
        inputPorts: [
          { id: "repositoryPath", schema: stringSchema, required: true },
          { id: "commitRange", schema: stringSchema, required: true },
        ],
        outputPorts: [{ id: "draft", schema: objectSchema, required: true }],
        execution: {
          ...draftStep.execution,
          resultContract: {
            acceptance: "accept_valid_report",
            outputSchema: draftResultSchema,
          },
        },
      },
      {
        id: "editorial-decision",
        kind: "decision",
        title: "Choose audience and tone",
        question: "Approve the draft and choose the audience and tone, or request revision.",
        inputSchema: objectSchema,
        outcomes: [
          {
            id: "approve",
            label: "Approve direction",
            response: "approve",
            runOutcome: "continue",
          },
          {
            id: "revise",
            label: "Request revision",
            response: "deny",
            runOutcome: "fail",
          },
          {
            id: "cancel",
            label: "Cancel",
            response: "cancel",
            runOutcome: "cancel",
          },
        ],
        dependsOn: ["draft-summary"],
        dependencyJoin: "all",
        inputPorts: [{ id: "draft", schema: objectSchema, required: true }],
        outputPorts: [{ id: "direction", schema: objectSchema, required: true }],
      },
      {
        ...renderStep,
        objective:
          "Use the structured draft and approved editorial direction to produce final Markdown as outputs.markdown.",
        dependsOn: ["editorial-decision"],
        inputPorts: [
          { id: "draft", schema: objectSchema, required: true },
          { id: "direction", schema: objectSchema, required: true },
        ],
        outputPorts: [{ id: "markdown", schema: stringSchema, required: true }],
        execution: {
          ...renderStep.execution,
          resultContract: { acceptance: "accept_valid_report", outputSchema: markdownResultSchema },
        },
      },
    ],
    dataBindings: [
      {
        id: "repository-input",
        source: { kind: "workflow_input", inputId: "repositoryPath" },
        target: {
          kind: "step_input",
          stepId: "draft-summary",
          inputId: "repositoryPath",
        },
      },
      {
        id: "range-input",
        source: { kind: "workflow_input", inputId: "commitRange" },
        target: { kind: "step_input", stepId: "draft-summary", inputId: "commitRange" },
      },
      {
        id: "draft-decision",
        source: { kind: "step_output", stepId: "draft-summary", outputId: "draft" },
        target: { kind: "step_input", stepId: "editorial-decision", inputId: "draft" },
      },
      {
        id: "draft-render",
        source: { kind: "step_output", stepId: "draft-summary", outputId: "draft" },
        target: { kind: "step_input", stepId: "render-markdown", inputId: "draft" },
      },
      {
        id: "decision-render",
        source: {
          kind: "step_output",
          stepId: "editorial-decision",
          outputId: "direction",
        },
        target: { kind: "step_input", stepId: "render-markdown", inputId: "direction" },
      },
      {
        id: "markdown-output",
        source: { kind: "step_output", stepId: "render-markdown", outputId: "markdown" },
        target: { kind: "workflow_output", outputId: "summaryMarkdown" },
      },
    ],
    policies: {
      failureMode: "fail_fast",
      defaultRetry: { maxAttempts: 2, backoffMs: 1_000 },
    },
  };
}

export function WorkflowsView({
  approvalStore,
  workflowRunId,
  workflowId = "",
  workflowExtractionId,
  contexts,
  providerInstances,
  sessions,
  onSelectWorkflow,
  onSelectWorkflowExtraction,
  onSelectWorkflowRun,
  onOpenSession,
  workflowTab,
  onSelectWorkflowTab,
}: WorkflowsViewProps) {
  // The tab lives in the URL (workflowTab) so a reload keeps it.
  const surface: WorkflowSurface =
    workflowTab ?? (workflowRunId ? "runs" : workflowExtractionId ? "extract" : "build");
  const setSurface = (tab: WorkflowSurface) => onSelectWorkflowTab?.(tab);
  const [workflows, setWorkflows] = useState<WorkflowRecord[]>([]);
  const [draft, setDraft] = useState<WorkflowAuthoredDraft>();
  const [authoringReadiness, setAuthoringReadiness] =
    useState<import("@agent-canvas/shared").WorkflowAuthoringReadiness>();
  const [authoringIssues, setAuthoringIssues] = useState<
    import("@agent-canvas/shared").WorkflowValidationIssue[]
  >([]);
  const [versions, setVersions] = useState<WorkflowVersion[]>([]);
  const [versionSelections, setVersionSelections] = useState<WorkflowVersionSelection[]>([]);
  const [activeVersion, setActiveVersion] = useState<number>();
  const [activeDigest, setActiveDigest] = useState<string>();
  const [activeSourceDigest, setActiveSourceDigest] = useState<string>();
  const [activeExecutable, setActiveExecutable] = useState<WorkflowAuthoredExecutableDocument>();
  const [selection, setSelection] = useState<WorkflowGraphSelection>();
  const [connectionTargetId, setConnectionTargetId] = useState("");
  const [bindingConnectorSelection, setBindingConnectorSelection] =
    useState<WorkflowBindingConnectorSelection>(emptyWorkflowBindingConnectorSelection);
  const [pinnedVersion, setPinnedVersion] = useState<number>();
  const [loadError, setLoadError] = useState("");
  const [workflowListError, setWorkflowListError] = useState("");
  const [workflowListLoaded, setWorkflowListLoaded] = useState(false);
  const [latestRuns, setLatestRuns] = useState<ReadonlyMap<string, WorkflowLatestRunSummary>>(
    new Map(),
  );
  const [mutationError, setMutationError] = useState("");
  const [conflictedMutations, setConflictedMutations] = useState<WorkflowDraftMutation[]>();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [improvementRuns, setImprovementRuns] = useState<WorkflowExecutionRun[]>([]);
  const [workflowExecutionProfiles, setWorkflowExecutionProfiles] = useState<
    WorkflowExecutionProfile[]
  >([]);
  const [improvementProposals, setImprovementProposals] = useState<WorkflowImprovementProposal[]>(
    [],
  );
  const [improvementSourceSnapshots, setImprovementSourceSnapshots] = useState<
    WorkflowImprovementSourceSnapshot[]
  >([]);
  const [improvementEvaluationCases, setImprovementEvaluationCases] = useState<
    WorkflowEvaluationCase[]
  >([]);
  const [selectedImprovementSources, setSelectedImprovementSources] = useState<
    WorkflowImprovementSourceSelection[]
  >([]);
  const [selectedProposalId, setSelectedProposalId] = useState<string>();
  const [selectedEvaluationCaseKey, setSelectedEvaluationCaseKey] = useState<string>();
  const [selectedEvaluationMode, setSelectedEvaluationMode] =
    useState<WorkflowEvaluationMode>("recorded_replay");
  const [selectedEvaluationReplayRunId, setSelectedEvaluationReplayRunId] = useState<string>();
  const [selectedEvaluationContextId, setSelectedEvaluationContextId] = useState<string>();
  const [evaluationRequestId, setEvaluationRequestId] = useState(() =>
    globalThis.crypto.randomUUID(),
  );
  const [evaluationJob, setEvaluationJob] = useState<WorkflowEvaluationJob>();
  const [evaluationActionPending, setEvaluationActionPending] = useState(false);
  const [evaluationModeUnavailableReason, setEvaluationModeUnavailableReason] = useState("");
  const [evaluationComparisons, setEvaluationComparisons] = useState<
    WorkflowEvaluationComparison[]
  >([]);
  const [comparisonDetail, setComparisonDetail] = useState<WorkflowEvaluationComparisonResponse>();
  const [comparisonBaselineRunId, setComparisonBaselineRunId] = useState<string>();
  const [comparisonCandidateRunId, setComparisonCandidateRunId] = useState<string>();
  const [comparisonRequestId, setComparisonRequestId] = useState(() =>
    globalThis.crypto.randomUUID(),
  );
  const comparisonRequestFence = useRef(createComparisonRequestFence());
  const [evaluationContextRevisions, setEvaluationContextRevisions] = useState<
    ReadonlyMap<string, WorkflowEvaluationContextRevisionResponse>
  >(() => new Map());
  const evaluationContextRevisionReadSequence = useRef(0);
  const [selectedAuthoringObjective, setSelectedAuthoringObjective] = useState("");
  const [selectedAuthoringError, setSelectedAuthoringError] = useState("");
  const [selectedAuthoringLaunch, setSelectedAuthoringLaunch] = useState("");
  const [authoringProposalId, setAuthoringProposalId] = useState(
    () => new URLSearchParams(window.location.search).get("proposalId") ?? "",
  );
  const [authoringOpen, setAuthoringOpen] = useState(() =>
    Boolean(new URLSearchParams(window.location.search).get("proposalId")),
  );
  const [authoringGoal, setAuthoringGoal] = useState("");
  const [authoringDraft, setAuthoringDraft] = useState<WorkflowAuthoredDraft>();
  const [authoringSelectionContext, setAuthoringSelectionContext] =
    useState<Pick<StartSelectedWorkflowAuthoringRequest, "selection" | "handlerId">>();
  const [openAuthoringProposals, setOpenAuthoringProposals] = useState<WorkflowAuthoringProposal[]>(
    [],
  );
  useEffect(() => {
    const sync = () => {
      const id = new URLSearchParams(window.location.search).get("proposalId") ?? "";
      setAuthoringProposalId(id);
      setAuthoringOpen(Boolean(id));
    };
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);
  // Chosen in Settings → Workflows; read when the view opens.
  const [authoringTargetPreference] = useState(() => readWorkflowAuthoringTargetPreference());
  const [draftMutations, setDraftMutations] = useState<WorkflowDraftMutationRecord[]>([]);
  const [improvementLoading, setImprovementLoading] = useState(false);
  const [improvementError, setImprovementError] = useState("");
  const draftRef = useRef<WorkflowAuthoredDraft | undefined>(undefined);
  const detailReadSequence = useRef(0);
  const workflowListReadSequence = useRef(0);
  const activationSequence = useRef(0);
  const detailScope = useRef({ workflowId });
  useLayoutEffect(() => {
    // Identity changes even for A → B → A, and cleanup invalidates unmounted reads/actions.
    detailScope.current = { workflowId };
    setMutationError("");
    setSaving(false);
    return () => {
      detailReadSequence.current += 1;
      workflowListReadSequence.current += 1;
      activationSequence.current += 1;
    };
  }, [workflowId]);
  const mutationQueue = useRef(Promise.resolve());
  useEffect(() => {
    if (!draft || draft.executable.documentSchemaVersion !== 5) return;
    let disposed = false;
    const id = draft.workflowId;
    const revision = draft.revision;
    setAuthoringReadiness(undefined);
    const refresh = () =>
      void workflowApi
        .standaloneDetail(id)
        .then((response) => {
          if (!disposed && response.draft.revision === revision) {
            setAuthoringReadiness(response.readiness);
            setAuthoringIssues(response.issues ?? []);
          }
        })
        .catch(() => undefined);
    refresh();
    const timer = setInterval(refresh, 2500);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [draft?.workflowId, draft?.revision]);
  const moveTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  draftRef.current = draft;

  const enabledProviders = providerInstances.filter((provider) => provider.enabled);
  const authoringTarget = useMemo(
    () =>
      resolveWorkflowAuthoringTarget({
        providerInstances,
        contexts,
        preference: authoringTargetPreference,
      }),
    [authoringTargetPreference, contexts, providerInstances],
  );
  const selectedProvider = authoringTarget.provider;
  useEffect(() => {
    void workflowApi
      .authoringProposals()
      .then((result) => setOpenAuthoringProposals(result.proposals))
      .catch(() => undefined);
  }, [authoringOpen]);
  const selectAuthoringProposal = (id: string) => {
    setAuthoringProposalId(id);
    setAuthoringOpen(true);
    const url = new URL(window.location.href);
    url.searchParams.set("proposalId", id);
    window.history.pushState({}, "", url);
  };
  const closeAuthoring = () => {
    setAuthoringOpen(false);
    setAuthoringProposalId("");
    setAuthoringDraft(undefined);
    setAuthoringGoal("");
    setAuthoringSelectionContext(undefined);
    const url = new URL(window.location.href);
    url.searchParams.delete("proposalId");
    window.history.pushState({}, "", url);
  };
  const authoringContext = authoringTarget.context;
  const extractionAuthoringTarget =
    selectedProvider && authoringContext
      ? {
          contextId: authoringContext.id,
          contextLabel: authoringContext.label,
          runtimeAdapter: selectedProvider.kind,
          providerInstanceId: selectedProvider.id,
          providerLabel: selectedProvider.label,
        }
      : undefined;
  const extractionAuthoringTargetError = !selectedProvider
    ? "Choose an enabled authoring provider."
    : !authoringContext
      ? "Choose an authoring context on the provider host."
      : undefined;
  const selectedExecutionProfile = useMemo(
    () =>
      [...workflowExecutionProfiles]
        .sort((left, right) => right.version - left.version)
        .find((profile) => profile.providerInstanceId === selectedProvider?.id) ??
      [...workflowExecutionProfiles].sort((left, right) => right.version - left.version)[0],
    [selectedProvider?.id, workflowExecutionProfiles],
  );

  // Resolve (creating on first use) the profile agent steps run under.
  const ensureExecutionProfile = async (): Promise<WorkflowExecutionProfile | undefined> => {
    if (selectedExecutionProfile) return selectedExecutionProfile;
    if (!selectedProvider) {
      setMutationError(
        "Add an enabled provider in Settings → Providers before adding agent steps.",
      );
      return undefined;
    }
    try {
      // The catalog is discovered inside a workspace.
      const query = new URLSearchParams({
        hostId: selectedProvider.hostId,
        ...(authoringTarget.context ? { contextId: authoringTarget.context.id } : {}),
      });
      const catalog = await jsonRequest<ProviderCatalog>(
        `/api/provider-instances/${encodeURIComponent(selectedProvider.id)}/conversation-catalog?${query}`,
      ).catch(() => undefined);
      const request = executionProfileRequest(selectedProvider, catalog, workflowExecutionProfiles);
      if ("error" in request) {
        setMutationError(request.error);
        return undefined;
      }
      const { profile } = await workflowApi.createExecutionProfile(request);
      setWorkflowExecutionProfiles((current) => [...current, profile]);
      return profile;
    } catch (reason) {
      setMutationError(errorText(reason));
      return undefined;
    }
  };

  const ensureExecutionProfileRef = useRef(ensureExecutionProfile);
  ensureExecutionProfileRef.current = ensureExecutionProfile;

  const loadWorkflows = useCallback(async () => {
    const scope = detailScope.current;
    if (workflowId !== scope.workflowId) return;
    const sequence = ++workflowListReadSequence.current;
    const isCurrent = () =>
      scope === detailScope.current && sequence === workflowListReadSequence.current;
    // Store notifications recreate the selection callback and refresh this list.
    // A successful list, including an empty one, remains usable during that read.
    setLoading(true);
    setLoadError("");
    // "Last run" is decoration on the list; the list stands without it.
    void workflowApi
      .latestRuns()
      .then((latest) => {
        if (isCurrent()) setLatestRuns(new Map(latest.runs.map((run) => [run.workflowId, run])));
      })
      .catch(() => undefined);
    try {
      const response = await workflowApi.standalone();
      if (!isCurrent()) return;
      setWorkflows(response.workflows);
      setWorkflowListLoaded(true);
      setWorkflowListError("");
    } catch (reason) {
      if (isCurrent()) setWorkflowListError(errorText(reason));
    } finally {
      if (isCurrent()) setLoading(false);
    }
    // Re-read the list when the selection changes, so returning to the list
    // shows what the workflow page changed.
  }, [workflowId]);

  const loadDetail = useCallback(async (id: string, preserveMutationError = false) => {
    const scope = detailScope.current;
    if (id !== scope.workflowId) return;
    const sequence = ++detailReadSequence.current;
    const isCurrent = () =>
      scope === detailScope.current && sequence === detailReadSequence.current;
    if (!id) {
      setDraft(undefined);
      setAuthoringReadiness(undefined);
      setAuthoringIssues([]);
      setDraftMutations([]);
      setVersions([]);
      setVersionSelections([]);
      setActiveVersion(undefined);
      setActiveDigest(undefined);
      setActiveSourceDigest(undefined);
      setActiveExecutable(undefined);
      return;
    }
    try {
      const response = await workflowApi.standaloneDetail(id);
      if (!isCurrent()) return;
      const projection = workflowDetailLoadProjection(response);
      setAuthoringReadiness(response.readiness);
      setAuthoringIssues(response.issues ?? []);
      setDraft(projection.draft);
      setDraftMutations(projection.draftMutations);
      setVersions(projection.versions);
      setVersionSelections(projection.versionSelections);
      setActiveVersion(projection.activeVersion);
      setActiveDigest(projection.activeDigest);
      setActiveSourceDigest(projection.activeSourceDigest);
      setActiveExecutable(projection.activeExecutable);
      setLoadError(projection.loadError);
      setWorkflows((current) => current.map((item) => (item.id === id ? response.workflow : item)));
      // Reloading the saved draft does not mean a refused activation succeeded.
      // Explicit reloads still clear superseded errors, including mutation conflicts.
      if (!preserveMutationError) setMutationError(projection.mutationError);
      setConflictedMutations(projection.conflictedMutations);
      if (!projection.draft) return;
      void workflowApi
        .standaloneDraftMutations(id)
        .then((ledger) => {
          if (isCurrent() && draftRef.current?.workflowId === id)
            setDraftMutations(ledger.mutations);
        })
        .catch(() => undefined);
    } catch (reason) {
      if (isCurrent()) setLoadError(errorText(reason));
    }
  }, []);

  const loadImprovement = useCallback(async (id: string) => {
    if (!id) {
      setImprovementRuns([]);
      setImprovementProposals([]);
      setImprovementSourceSnapshots([]);
      setImprovementEvaluationCases([]);
      setWorkflowExecutionProfiles([]);
      return;
    }
    setImprovementLoading(true);
    setImprovementError("");
    try {
      const [runs, proposals, profiles] = await Promise.all([
        workflowApi.executionRuns(),
        workflowApi.improvementProposals(id),
        workflowApi.executionProfiles(),
      ]);
      setImprovementRuns([...runs.runs]);
      setWorkflowExecutionProfiles([...profiles.profiles]);
      setImprovementProposals([...proposals.proposals]);
      setImprovementSourceSnapshots([...(proposals.sourceSnapshots ?? [])]);
      setImprovementEvaluationCases([...(proposals.evaluationCases ?? [])]);
      setSelectedProposalId((current) =>
        current && proposals.proposals.some((proposal) => proposal.id === current)
          ? current
          : proposals.proposals[0]?.id,
      );
      setSelectedEvaluationCaseKey((current) => {
        const cases = proposals.evaluationCases ?? [];
        return current && cases.some((item) => workflowEvaluationCaseKey(item) === current)
          ? current
          : cases[0]
            ? workflowEvaluationCaseKey(cases[0])
            : undefined;
      });
    } catch (reason) {
      setImprovementError(errorText(reason));
    } finally {
      setImprovementLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadWorkflows();
  }, [loadWorkflows]);
  useEffect(() => {
    if (workflowRunId && !workflowTab) onSelectWorkflowTab?.("runs");
  }, [workflowRunId, workflowTab, onSelectWorkflowTab]);
  useEffect(() => {
    void loadDetail(workflowId);
    void loadImprovement(workflowId);
    setSelection(undefined);
    setPinnedVersion(undefined);
    setConflictedMutations(undefined);
    setSelectedImprovementSources([]);
    setEvaluationJob(undefined);
    setEvaluationModeUnavailableReason("");
  }, [loadDetail, loadImprovement, workflowId]);
  useEffect(
    () => () => {
      for (const timer of moveTimers.current.values()) clearTimeout(timer);
    },
    [],
  );

  const mutate = useCallback(
    (mutations: WorkflowDraftMutation[]) => {
      const id = workflowId;
      const clientMutationId = globalThis.crypto.randomUUID();
      mutationQueue.current = mutationQueue.current
        .catch(() => undefined)
        .then(async () => {
          const current = draftRef.current;
          if (!id || !current) return;
          setSaving(true);
          setMutationError("");
          try {
            const response = await workflowApi.mutateStandaloneDraft(id, {
              expectedRevision: current.revision,
              expectedLayoutRevision: current.layoutRevision,
              clientMutationId,
              mutations,
            });
            setDraft(response.draft);
            setConflictedMutations(undefined);
          } catch (reason) {
            setMutationError(errorText(reason));
            if (jsonRequestStatus(reason) === 409) {
              // Keep the current draft on screen. A silent reload here would
              // erase an operator's in-progress inspector edit and hide the
              // exact change that collided with someone else's revision.
              setConflictedMutations(mutations);
              return;
            }
            await loadDetail(id);
          } finally {
            setSaving(false);
          }
        });
    },
    [loadDetail, workflowId],
  );

  const executionDraft = draft && isWorkflowExecutionDraft(draft) ? draft : undefined;
  const graph = useMemo(
    () =>
      draft ? graphFromDraft(draft, authoringReadiness?.preparation) : { nodes: [], edges: [] },
    [draft, authoringReadiness?.preparation],
  );
  const callbacks = useMemo<WorkflowGraphCallbacks>(
    () => ({
      onAddNode: (node) => {
        if (
          draftRef.current?.executable.documentSchemaVersion === 4 ||
          draftRef.current?.executable.documentSchemaVersion === 5
        ) {
          setMutationError(
            "Add schema-v4/v5 branches and joins from the branch and join inspector.",
          );
          return;
        }
        const id = `step-${globalThis.crypto.randomUUID()}`;
        const add = (step: WorkflowAuthoringStep) => {
          mutate([
            {
              type: "add_step",
              step,
            },
            { type: "move_step", stepId: id, x: node.position.x, y: node.position.y },
          ]);
          setSelection({ kind: "node", id });
        };
        if (node.kind === "decision") {
          add(defaultDecisionStep(id, node.title));
          return;
        }
        void ensureExecutionProfileRef.current().then((profile) => {
          if (profile) add(defaultAgentStep(id, profile, node.title));
        });
      },
      onRemoveNode: (stepId) => {
        if (
          draftRef.current?.executable.documentSchemaVersion === 4 ||
          draftRef.current?.executable.documentSchemaVersion === 5
        ) {
          setMutationError("Remove schema-v4/v5 steps from the branch and join inspector.");
          return;
        }
        // A drag is debounced so it does not create a revision for every
        // pointer sample. Removal is authoritative, however: cancel a queued
        // position write before deleting its target to avoid a late
        // `move_step` against an already-removed stable id.
        const pendingMove = moveTimers.current.get(stepId);
        if (pendingMove) clearTimeout(pendingMove);
        moveTimers.current.delete(stepId);
        mutate([{ type: "remove_step", stepId }]);
      },
      onConnect: ({ sourceId, targetId }) => {
        if (
          draftRef.current?.executable.documentSchemaVersion === 4 ||
          draftRef.current?.executable.documentSchemaVersion === 5
        ) {
          setMutationError("Connect schema-v4/v5 dependencies from the branch and join inspector.");
          return;
        }
        mutate([{ type: "connect_dependency", stepId: targetId, dependsOnStepId: sourceId }]);
      },
      onDisconnect: (edgeId) => {
        if (
          draftRef.current?.executable.documentSchemaVersion === 4 ||
          draftRef.current?.executable.documentSchemaVersion === 5
        ) {
          setMutationError(
            "Disconnect schema-v4/v5 dependencies from the branch and join inspector.",
          );
          return;
        }
        if (edgeId.startsWith("binding:")) {
          mutate([{ type: "disconnect_binding", bindingId: edgeId.slice("binding:".length) }]);
        } else {
          const edge = graph.edges.find((item) => item.id === edgeId);
          if (edge)
            mutate([
              {
                type: "disconnect_dependency",
                stepId: edge.targetId,
                dependsOnStepId: edge.sourceId,
              },
            ]);
        }
      },
      onReconnect: (edgeId, endpoints) => {
        if (
          draftRef.current?.executable.documentSchemaVersion === 4 ||
          draftRef.current?.executable.documentSchemaVersion === 5
        ) {
          setMutationError(
            "Reconnect schema-v4/v5 dependencies from the branch and join inspector.",
          );
          return;
        }
        const edge = graph.edges.find((item) => item.id === edgeId);
        if (!edge) {
          setMutationError("This connection is no longer part of the current draft.");
          return;
        }
        if (edgeId.startsWith("binding:")) {
          setMutationError(
            "Reconnect data bindings from the inspector so their typed output and input ports remain explicit.",
          );
          return;
        }
        mutate([
          {
            type: "disconnect_dependency",
            stepId: edge.targetId,
            dependsOnStepId: edge.sourceId,
          },
          {
            type: "connect_dependency",
            stepId: endpoints.targetId,
            dependsOnStepId: endpoints.sourceId,
          },
        ]);
      },
      onMoveNode: (stepId, position) => {
        const previous = moveTimers.current.get(stepId);
        if (previous) clearTimeout(previous);
        moveTimers.current.set(
          stepId,
          setTimeout(() => {
            moveTimers.current.delete(stepId);
            mutate([{ type: "move_step", stepId, x: position.x, y: position.y }]);
          }, 250),
        );
      },
      onSelect: setSelection,
    }),
    [graph.edges, mutate],
  );

  const selectedNodeId = selection?.kind === "node" ? selection.id : undefined;
  const selectedNode = selectedNodeId
    ? graph.nodes.find((node) => node.id === selectedNodeId)
    : undefined;
  const currentBindingSelectionKey = selection ? `${selection.kind}:${selection.id}` : "";
  const effectiveBindingConnectorSelection = selection
    ? workflowBindingConnectorSelectionForKey(bindingConnectorSelection, currentBindingSelectionKey)
    : bindingConnectorSelection;
  const {
    workflowInputId: effectiveBindingWorkflowInputId,
    workflowInputPortId: effectiveBindingWorkflowInputPortId,
    outputId: effectiveBindingOutputId,
    targetId: effectiveBindingTargetId,
    inputId: effectiveBindingInputId,
  } = effectiveBindingConnectorSelection;
  const bindingConnectorActionState = workflowBindingConnectorActionState(
    effectiveBindingConnectorSelection,
  );
  const selectedEdge =
    selection?.kind === "edge" ? graph.edges.find((edge) => edge.id === selection.id) : undefined;
  const selectedStep = selectedNode
    ? executionDraft?.executable.steps.find((step) => step.id === selectedNode.id)
    : undefined;
  const selectedV4Step =
    selectedNode &&
    (draft?.executable.documentSchemaVersion === 4 || draft?.executable.documentSchemaVersion === 5)
      ? (draft.executable.documentSchemaVersion === 5
          ? workflowV5GraphProjection(draft.executable)
          : draft.executable
        ).steps.find((step) => step.id === selectedNode.id)
      : undefined;
  const selectedBinding =
    selectedEdge?.kind === "binding"
      ? executionDraft?.executable.dataBindings.find(
          (binding) => binding.id === selectedEdge.id.slice("binding:".length),
        )
      : undefined;
  const selectedBindingSource = selectedBinding?.source;
  const bindingSourceStep = selectedNode
    ? executionDraft?.executable.steps.find((step) => step.id === selectedNode.id)
    : selectedBindingSource?.kind === "step_output"
      ? executionDraft?.executable.steps.find((step) => step.id === selectedBindingSource.stepId)
      : undefined;
  const bindingTargetStep = executionDraft?.executable.steps.find(
    (step) => step.id === effectiveBindingTargetId,
  );
  const selectedWorkflowInput = executionDraft?.executable.inputs.find(
    (input) => input.id === effectiveBindingWorkflowInputId,
  );
  const stepOutputCompatibleInputs =
    executionDraft && bindingSourceStep && effectiveBindingOutputId && bindingTargetStep
      ? workflowBindingCompatibleInputs(
          executionDraft.executable,
          {
            kind: "step_output",
            stepId: bindingSourceStep.id,
            outputId: effectiveBindingOutputId,
          },
          bindingTargetStep.id,
        )
      : [];
  const workflowInputCompatibleInputs =
    executionDraft && selectedStep && selectedWorkflowInput
      ? workflowBindingCompatibleInputs(
          executionDraft.executable,
          { kind: "workflow_input", inputId: selectedWorkflowInput.id },
          selectedStep.id,
        )
      : [];
  const selectedWorkflowInputTargetBinding =
    executionDraft && selectedStep && effectiveBindingWorkflowInputPortId
      ? executionDraft.executable.dataBindings.find(
          (binding) =>
            binding.target.kind === "step_input" &&
            binding.target.stepId === selectedStep.id &&
            binding.target.inputId === effectiveBindingWorkflowInputPortId,
        )
      : undefined;
  const connectionOptions = graph.nodes
    .filter((node) => node.id !== selectedNode?.id && node.id !== selectedEdge?.sourceId)
    .map((node) => ({ value: node.id, label: node.title }));
  const bindingTargetOptions = graph.nodes
    .filter((node) => node.id !== bindingSourceStep?.id)
    .map((node) => ({ value: node.id, label: node.title }));
  const selectedAuthoringSelection: StartSelectedWorkflowAuthoringRequest["selection"] | undefined =
    selection?.kind === "node"
      ? { kind: "node", nodeId: selection.id }
      : selection?.kind === "edge"
        ? { kind: "edge", edgeId: selection.id }
        : undefined;

  useEffect(() => {
    if (!selectedBinding) {
      setBindingConnectorSelection(emptyWorkflowBindingConnectorSelection());
      return;
    }
    if (selectedBinding.target.kind !== "step_input") return;
    setBindingConnectorSelection({
      ...emptyWorkflowBindingConnectorSelection(currentBindingSelectionKey),
      workflowInputId:
        selectedBinding.source.kind === "workflow_input" ? selectedBinding.source.inputId : "",
      outputId:
        selectedBinding.source.kind === "step_output" ? selectedBinding.source.outputId : "",
      targetId: selectedBinding.target.stepId,
      inputId: selectedBinding.target.inputId,
    });
  }, [currentBindingSelectionKey, selectedBinding]);

  useEffect(() => {
    if (!selectedNodeId) return;
    setBindingConnectorSelection(
      emptyWorkflowBindingConnectorSelection(currentBindingSelectionKey),
    );
  }, [currentBindingSelectionKey, selectedNodeId]);

  const createStarter = async () => {
    setMutationError("");
    const profile = await ensureExecutionProfile();
    if (!profile) return;
    const id = `change-summary-${Date.now()}`;
    setSaving(true);
    try {
      const response = await workflowApi.createStandalone({
        workflowId: id,
        executable: summaryWorkflow(profile),
        layout: {
          steps: [
            { stepId: "draft-summary", x: 80, y: 120 },
            { stepId: "editorial-decision", x: 400, y: 120 },
            { stepId: "render-markdown", x: 720, y: 120 },
          ],
          groups: [],
        },
      });
      setWorkflows((current) => [response.workflow, ...current]);
      onSelectWorkflow(id);
      setDraft(response.draft);
    } catch (reason) {
      setMutationError(errorText(reason));
    } finally {
      setSaving(false);
    }
  };

  const createWithAgent = async () => {
    setAuthoringDraft(undefined);
    setAuthoringGoal("");
    setAuthoringOpen(true);
  };

  const activate = async () => {
    const authored = draftRef.current;
    const current = workflowActivationTarget(authored);
    if (!current || current.workflowId !== workflowId) return;
    const scope = detailScope.current;
    const sequence = ++activationSequence.current;
    const isCurrent = () =>
      scope === detailScope.current && sequence === activationSequence.current;
    // An older detail read must not replace this activation's state or error.
    detailReadSequence.current += 1;
    setSaving(true);
    setMutationError("");
    try {
      const response = await workflowApi.activateStandalone(current.workflowId, {
        expectedRevision: current.revision,
        expectedLayoutRevision: current.layoutRevision,
      });
      if (!isCurrent()) return;
      setActiveVersion(response.version.version);
      setActiveDigest(response.version.digest);
      setActiveExecutable(response.version.executable);
      await Promise.all([loadWorkflows(), loadDetail(current.workflowId)]);
    } catch (reason) {
      if (!isCurrent()) return;
      setMutationError(errorText(reason));
      await loadDetail(current.workflowId, true);
    } finally {
      if (isCurrent()) setSaving(false);
    }
  };

  const undo = async () => {
    const current = draftRef.current;
    if (!current) return;
    setSaving(true);
    try {
      const response = await workflowApi.undoStandaloneDraft(current.workflowId, {
        expectedRevision: current.revision,
        expectedLayoutRevision: current.layoutRevision,
        clientMutationId: globalThis.crypto.randomUUID(),
      });
      setDraft(response.draft);
      setMutationError("");
      setConflictedMutations(undefined);
    } catch (reason) {
      setMutationError(errorText(reason));
      if (jsonRequestStatus(reason) === 409) return;
      await loadDetail(current.workflowId);
    } finally {
      setSaving(false);
    }
  };

  const retryConflictedMutations = async () => {
    const id = workflowId;
    const pending = conflictedMutations;
    if (!id || !pending?.length) return;
    setSaving(true);
    try {
      // The retry deliberately starts from a freshly read revision, but only
      // when the operator asks for it. The normal conflict path preserves the
      // visible draft rather than silently replacing it.
      const fresh = await workflowApi.standaloneDraft(id);
      const response = await workflowApi.mutateStandaloneDraft(id, {
        expectedRevision: fresh.draft.revision,
        expectedLayoutRevision: fresh.draft.layoutRevision,
        clientMutationId: globalThis.crypto.randomUUID(),
        mutations: pending,
      });
      setDraft(response.draft);
      setMutationError("");
      setConflictedMutations(undefined);
    } catch (reason) {
      setMutationError(errorText(reason));
    } finally {
      setSaving(false);
    }
  };

  const rollback = async (version: number) => {
    const current = draftRef.current;
    if (!current) return;
    setSaving(true);
    setMutationError("");
    try {
      const response = await workflowApi.rollbackStandalone(current.workflowId, { version });
      setActiveVersion(response.version.version);
      setActiveDigest(response.version.digest);
      setActiveExecutable(response.version.executable);
      await Promise.all([loadDetail(current.workflowId), loadWorkflows()]);
    } catch (reason) {
      setMutationError(errorText(reason));
    } finally {
      setSaving(false);
    }
  };

  const connectTypedBinding = () => {
    if (
      !executionDraft ||
      !bindingSourceStep ||
      !bindingTargetStep ||
      !effectiveBindingOutputId ||
      !effectiveBindingInputId
    )
      return;
    try {
      const binding = createWorkflowTypedDataBinding({
        executable: executionDraft.executable,
        id: `binding-${globalThis.crypto.randomUUID()}`,
        source: {
          kind: "step_output",
          stepId: bindingSourceStep.id,
          outputId: effectiveBindingOutputId,
        },
        targetStepId: bindingTargetStep.id,
        targetInputId: effectiveBindingInputId,
      });
      mutate([{ type: "connect_binding", binding }]);
      setBindingConnectorSelection((current) =>
        updateWorkflowBindingConnectorSelection(current, currentBindingSelectionKey, {
          outputId: "",
          targetId: "",
          inputId: "",
        }),
      );
    } catch (reason) {
      setMutationError(errorText(reason));
    }
  };

  const connectWorkflowInputBinding = () => {
    if (
      !executionDraft ||
      !selectedStep ||
      !selectedWorkflowInput ||
      !effectiveBindingWorkflowInputPortId
    )
      return;
    try {
      const binding = createWorkflowTypedDataBinding({
        executable: executionDraft.executable,
        id: selectedWorkflowInputTargetBinding?.id ?? `binding-${globalThis.crypto.randomUUID()}`,
        source: { kind: "workflow_input", inputId: selectedWorkflowInput.id },
        targetStepId: selectedStep.id,
        targetInputId: effectiveBindingWorkflowInputPortId,
      });
      if (
        selectedWorkflowInputTargetBinding &&
        selectedWorkflowInputTargetBinding.source.kind !== "workflow_input"
      ) {
        throw new Error(
          "This step input already has a step-output binding. Disconnect it before choosing a parent workflow input.",
        );
      }
      mutate(
        selectedWorkflowInputTargetBinding
          ? typedBindingReconnectMutations(selectedWorkflowInputTargetBinding, binding)
          : [{ type: "connect_binding", binding }],
      );
      setBindingConnectorSelection((current) =>
        updateWorkflowBindingConnectorSelection(current, currentBindingSelectionKey, {
          workflowInputId: "",
          workflowInputPortId: "",
        }),
      );
    } catch (reason) {
      setMutationError(errorText(reason));
    }
  };

  const reconnectTypedBinding = () => {
    if (
      !executionDraft ||
      !selectedBinding ||
      selectedBinding.source.kind !== "step_output" ||
      !bindingSourceStep ||
      !bindingTargetStep ||
      !effectiveBindingOutputId ||
      !effectiveBindingInputId
    )
      return;
    try {
      const replacement = createWorkflowTypedDataBinding({
        executable: executionDraft.executable,
        id: selectedBinding.id,
        source: {
          kind: "step_output",
          stepId: bindingSourceStep.id,
          outputId: effectiveBindingOutputId,
        },
        targetStepId: bindingTargetStep.id,
        targetInputId: effectiveBindingInputId,
      });
      mutate(typedBindingReconnectMutations(selectedBinding, replacement));
    } catch (reason) {
      setMutationError(errorText(reason));
    }
  };

  const hasUnpublishedChanges = Boolean(
    draft &&
    (!activeSourceDigest || workflowCanonicalDigest(draft.executable) !== activeSourceDigest),
  );
  const selectedWorkflow = workflows.find((item) => item.id === workflowId);
  const activationState = workflowActivationState(
    draft,
    saving,
    hasUnpublishedChanges,
    selectedWorkflow?.runtimeEnabled,
  );

  const improvementSourceOptions = useMemo<WorkflowImprovementSourceOption[]>(() => {
    const contextId = authoringContext?.id;
    const sessionOptions = sessions
      .filter((session) => session.contextId === contextId)
      .map((session) => ({
        selection: { kind: "session" as const, sessionId: session.id },
        label: session.title || `Session ${session.id.slice(0, 8)}`,
        description: `Session · ${session.status} · ${session.updatedAt}`,
      }));
    const runOptions = improvementRuns
      .filter(
        (run) =>
          contextId &&
          Object.values(run.resolvedExecutions).some(
            (execution) => execution.contextId === contextId,
          ),
      )
      .map((run) => ({
        selection: { kind: "workflow_run" as const, runId: run.id },
        label: `${run.workflowId} · ${run.status}`,
        description: `Workflow run ${run.id} · version ${run.workflowVersion} · ${run.updatedAt}`,
      }));
    return [...sessionOptions, ...runOptions];
  }, [authoringContext?.id, improvementRuns, sessions]);

  const selectedEvaluationCase = useMemo(
    () => workflowEvaluationCaseForKey(improvementEvaluationCases, selectedEvaluationCaseKey),
    [improvementEvaluationCases, selectedEvaluationCaseKey],
  );
  const selectedImprovementProposal = improvementProposals.find(
    (proposal) => proposal.id === selectedProposalId,
  );
  const currentComparisonScope = comparisonScopeKey(workflowId, selectedImprovementProposal?.id);
  useEffect(() => {
    comparisonRequestFence.current.invalidate(currentComparisonScope);
    const request = comparisonRequestFence.current.begin(currentComparisonScope);
    // A proposal can be selected automatically as improvement data loads, so
    // this reset must follow the selected key rather than only a UI callback.
    setEvaluationComparisons([]);
    setComparisonDetail(undefined);
    setComparisonBaselineRunId(undefined);
    setComparisonCandidateRunId(undefined);
    setComparisonRequestId(globalThis.crypto.randomUUID());
    setEvaluationActionPending(false);
    if (!workflowId || !selectedImprovementProposal) {
      return;
    }
    void workflowApi
      .evaluationComparisons(workflowId, selectedImprovementProposal.id)
      .then((response) => {
        if (!comparisonRequestFence.current.isCurrent(request)) return;
        setEvaluationComparisons([...response.comparisons]);
      })
      .catch((reason) => {
        if (comparisonRequestFence.current.isCurrent(request)) {
          setImprovementError(errorText(reason));
        }
      });
  }, [currentComparisonScope, selectedImprovementProposal, workflowId]);
  useEffect(() => {
    const sequence = ++evaluationContextRevisionReadSequence.current;
    if (!contexts.length) {
      setEvaluationContextRevisions(new Map());
      return;
    }
    void Promise.all(
      contexts.map(async (context) => {
        try {
          const response = await workflowApi.evaluationContextRevision({
            hostId: context.hostId,
            contextId: context.id,
          });
          return response.hostId === context.hostId && response.contextId === context.id
            ? ([evaluationContextRevisionKey(context.hostId, context.id), response] as const)
            : undefined;
        } catch {
          return undefined;
        }
      }),
    ).then((entries) => {
      if (sequence !== evaluationContextRevisionReadSequence.current) return;
      setEvaluationContextRevisions(
        new Map(entries.filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))),
      );
    });
  }, [contexts]);
  const evaluationReplayOptions = useMemo<WorkflowEvaluationReplayOption[]>(() => {
    if (!selectedImprovementProposal) return [];
    const snapshotIds = new Set([
      ...selectedImprovementProposal.sourceSnapshotIds,
      ...(selectedEvaluationCase?.sourceSnapshotIds ?? []),
    ]);
    const pinnedRunIds = new Set(
      improvementSourceSnapshots
        .filter((snapshot) => snapshotIds.has(snapshot.id))
        .flatMap((snapshot) => snapshot.sources)
        .flatMap((source) => (source.kind === "workflow_run" ? [source.runId] : [])),
    );
    return improvementRuns
      .filter((run) => pinnedRunIds.has(run.id))
      .map((run) => {
        const digestMatches =
          run.workflowDigest === selectedImprovementProposal.proposedExecutableDigest;
        const inputsMatch =
          selectedEvaluationCase !== undefined &&
          canonicalWorkflowJson(run.inputs) ===
            canonicalWorkflowJson(selectedEvaluationCase.inputs);
        const isAvailable = run.status !== "running" && digestMatches && inputsMatch;
        const unavailableReason =
          run.status === "running"
            ? "The recorded run is not terminal."
            : !digestMatches
              ? "The run does not use the proposal's exact executable digest."
              : !inputsMatch
                ? "The run inputs do not match the selected case revision."
                : undefined;
        return {
          sourceRunId: run.id,
          label: `${run.workflowId} · ${run.status}`,
          description: `Run ${run.id} · version ${run.workflowVersion}`,
          isAvailable,
          unavailableReason,
        };
      });
  }, [
    improvementRuns,
    improvementSourceSnapshots,
    selectedEvaluationCase,
    selectedImprovementProposal,
  ]);
  const comparisonReplayOptions = useMemo(() => {
    const candidateDigest = selectedImprovementProposal?.proposedExecutableDigest;
    const baselineDigest =
      selectedImprovementProposal?.baseDraftExecutableDigest ??
      selectedImprovementProposal?.baseExecutableDigest;
    const snapshotIds = new Set([
      ...(selectedImprovementProposal?.sourceSnapshotIds ?? []),
      ...(selectedEvaluationCase?.sourceSnapshotIds ?? []),
    ]);
    const pinnedRunIds = new Set(
      improvementSourceSnapshots
        .filter((snapshot) => snapshotIds.has(snapshot.id))
        .flatMap((snapshot) => snapshot.sources)
        .flatMap((source) => (source.kind === "workflow_run" ? [source.runId] : [])),
    );
    const options = (digest: string | undefined): WorkflowComparisonRunOption[] =>
      improvementRuns.map((run) => {
        const digestMatches = Boolean(digest) && run.workflowDigest === digest;
        const inputsMatch =
          selectedEvaluationCase !== undefined &&
          canonicalWorkflowJson(run.inputs) ===
            canonicalWorkflowJson(selectedEvaluationCase.inputs);
        return {
          sourceRunId: run.id,
          label: `${run.workflowId} · ${run.status}`,
          description: `Run ${run.id} · version ${run.workflowVersion}`,
          isAvailable:
            pinnedRunIds.has(run.id) &&
            ["succeeded", "failed", "cancelled"].includes(run.status) &&
            digestMatches &&
            inputsMatch,
          unavailableReason: !pinnedRunIds.has(run.id)
            ? "Run is not pinned in an authorized proposal or case source snapshot."
            : !["succeeded", "failed", "cancelled"].includes(run.status)
              ? "Run is not terminal."
              : !digest
                ? "The selected proposal does not provide this subject's exact executable digest."
                : !digestMatches
                  ? "The run does not use this subject's exact executable digest."
                  : !inputsMatch
                    ? "The run inputs do not match the selected case revision."
                    : undefined,
        };
      });
    return { baseline: options(baselineDigest), candidate: options(candidateDigest) };
  }, [
    improvementRuns,
    improvementSourceSnapshots,
    selectedEvaluationCase,
    selectedImprovementProposal,
  ]);
  const evaluationExecutionOptions = useMemo<WorkflowEvaluationExecutionOption[]>(() => {
    const enabled = new Map(
      providerInstances
        .filter((provider) => provider.enabled)
        .map((provider) => [provider.id, provider]),
    );
    return contexts.flatMap((context) => {
      const profiles = workflowExecutionProfiles
        .filter((profile) => enabled.get(profile.providerInstanceId)?.hostId === context.hostId)
        .sort((left, right) => right.version - left.version);
      const profile = profiles[0];
      const provider = profile
        ? enabled.get(profile.providerInstanceId)
        : enabledProviders.find((candidate) => candidate.hostId === context.hostId);
      if (!provider) return [];
      const runtimeMode =
        profile?.runtimeMode ??
        (provider.transport === "codex-app-server" ? "approval-required" : "auto");
      const contextRevision = evaluationContextRevisions.get(
        evaluationContextRevisionKey(context.hostId, context.id),
      );
      const exactRevision =
        contextRevision?.eligible && contextRevision.contextRevisionId.trim()
          ? contextRevision.contextRevisionId
          : undefined;
      const availableModes: Extract<WorkflowEvaluationMode, "isolated" | "real_provider">[] =
        exactRevision
          ? [
              "real_provider",
              ...(["repo_worktree", "controlled_workspace"].includes(context.type) &&
              context.managedBy === "agent-canvas"
                ? (["isolated"] as const)
                : []),
            ]
          : [];
      return [
        {
          selection: {
            contextId: context.id,
            providerInstanceId: provider.id,
            runtimeAdapter: profile?.runtimeAdapter ?? provider.kind,
            runtimeMode,
            ...(exactRevision ? { contextRevisionId: exactRevision } : {}),
          },
          label: context.label,
          description: [
            profile
              ? `${profile.title} · ${profile.id}@${profile.version}`
              : `${provider.label} · unpinned fallback`,
            evaluationContextRevisionReason(contextRevision),
          ].join(" · "),
          availableModes,
        },
      ];
    });
  }, [
    contexts,
    enabledProviders,
    evaluationContextRevisions,
    providerInstances,
    workflowExecutionProfiles,
  ]);

  useEffect(() => {
    setSelectedEvaluationReplayRunId((current) =>
      current && evaluationReplayOptions.some((option) => option.sourceRunId === current)
        ? current
        : evaluationReplayOptions.find((option) => option.isAvailable !== false)?.sourceRunId,
    );
  }, [evaluationReplayOptions]);
  useEffect(() => {
    setSelectedEvaluationContextId((current) =>
      current &&
      evaluationExecutionOptions.some(
        (option) =>
          option.selection.contextId === current && Boolean(option.availableModes?.length),
      )
        ? current
        : evaluationExecutionOptions.find((option) => option.availableModes?.length)?.selection
            .contextId,
    );
  }, [evaluationExecutionOptions]);

  const authorWithAgent = async () => {
    if (!draft) return;
    setAuthoringDraft(draft);
    setAuthoringGoal("");
    setAuthoringSelectionContext(undefined);
    setAuthoringOpen(true);
  };

  const editSelectionWithAgent = async () => {
    const current = draftRef.current;
    const objective = selectedAuthoringObjective.trim();
    if (!current || !selectedAuthoringSelection) return;
    if (!objective) {
      setSelectedAuthoringError("Describe the change you want the agent to make.");
      return;
    }
    setSelectedAuthoringError("");
    setSelectedAuthoringLaunch("");
    setAuthoringDraft(current);
    setAuthoringGoal(objective);
    setAuthoringSelectionContext({ selection: selectedAuthoringSelection });
    setAuthoringOpen(true);
  };

  const improveWithAgent = async () => {
    if (!draft || !selectedProvider || !authoringContext || !selectedImprovementSources.length)
      return;
    setImprovementLoading(true);
    setImprovementError("");
    try {
      const response = await startSession({
        hostId: selectedProvider.hostId,
        contextId: authoringContext.id,
        runtimeAdapter: selectedProvider.kind,
        providerInstanceId: selectedProvider.id,
        title: `Improve · ${draft.executable.title}`,
        prompt: `Improve standalone workflow ${draft.workflowId} from the selected prior sources ${JSON.stringify(selectedImprovementSources)}. First call resolve_workflow_improvement_sources so the durable snapshot and transient redacted source context are authoritative. Analyze that context, read the current workflow draft, then call submit_workflow_improvement_proposal against behavior revision ${draft.revision} and layout revision ${draft.layoutRevision}. Include at least one revisioned evaluation case. Submit reviewable atomic mutations and rationale only; do not apply or activate the proposal. Never claim provider-backed evaluation unless a real provider execution receipt proves it.`,
        mode: "real",
      });
      onOpenSession?.(response.session.id);
    } catch (reason) {
      setImprovementError(errorText(reason));
    } finally {
      setImprovementLoading(false);
    }
  };

  const applyImprovementProposal = async (proposal: WorkflowImprovementProposal) => {
    const current = draftRef.current;
    if (!current) return;
    setImprovementLoading(true);
    setImprovementError("");
    try {
      const response = await workflowApi.applyImprovementProposal(current.workflowId, proposal.id, {
        expectedRevision: current.revision,
        expectedLayoutRevision: current.layoutRevision,
        clientMutationId: globalThis.crypto.randomUUID(),
      });
      setDraft(response.mutation.draft);
      await loadImprovement(current.workflowId);
    } catch (reason) {
      setImprovementError(errorText(reason));
      await Promise.all([loadDetail(current.workflowId), loadImprovement(current.workflowId)]);
    } finally {
      setImprovementLoading(false);
    }
  };

  const startEvaluation = async (proposalId: string, request: StartWorkflowEvaluationRequest) => {
    if (!workflowId) return;
    setEvaluationActionPending(true);
    setEvaluationModeUnavailableReason("");
    try {
      const response = await workflowApi.startEvaluation(workflowId, proposalId, request);
      setEvaluationJob(response.job);
      setEvaluationRequestId(globalThis.crypto.randomUUID());
    } catch (reason) {
      if (jsonRequestStatus(reason) === 409) setEvaluationModeUnavailableReason(errorText(reason));
      else setImprovementError(errorText(reason));
    } finally {
      setEvaluationActionPending(false);
    }
  };

  const reconcileEvaluation = async (job: WorkflowEvaluationJob) => {
    if (!workflowId) return;
    setEvaluationActionPending(true);
    setEvaluationModeUnavailableReason("");
    try {
      const response = await workflowApi.reconcileEvaluation(workflowId, job.proposalId, job.id);
      setEvaluationJob(response.job);
    } catch (reason) {
      if (jsonRequestStatus(reason) === 409) setEvaluationModeUnavailableReason(errorText(reason));
      else setImprovementError(errorText(reason));
    } finally {
      setEvaluationActionPending(false);
    }
  };
  const loadComparison = async (comparisonId: string) => {
    if (!workflowId || !selectedImprovementProposal) return;
    const request = comparisonRequestFence.current.begin(currentComparisonScope);
    try {
      const response = await workflowApi.evaluationComparison(
        workflowId,
        selectedImprovementProposal.id,
        comparisonId,
      );
      if (comparisonRequestFence.current.isCurrent(request)) setComparisonDetail(response);
    } catch (reason) {
      if (comparisonRequestFence.current.isCurrent(request)) setImprovementError(errorText(reason));
    }
  };
  const startComparison = async (
    proposalId: string,
    request: import("@agent-canvas/shared").StartWorkflowEvaluationComparisonRequest,
  ) => {
    if (!workflowId) return;
    const requestToken = comparisonRequestFence.current.begin(currentComparisonScope);
    setEvaluationActionPending(true);
    try {
      const response = await workflowApi.startEvaluationComparison(workflowId, proposalId, request);
      if (!comparisonRequestFence.current.isCurrent(requestToken)) return;
      setEvaluationComparisons((current) => [response.comparison, ...current]);
      setComparisonDetail(response);
      setComparisonRequestId(globalThis.crypto.randomUUID());
    } catch (reason) {
      if (comparisonRequestFence.current.isCurrent(requestToken))
        setImprovementError(errorText(reason));
    } finally {
      if (comparisonRequestFence.current.isCurrent(requestToken)) setEvaluationActionPending(false);
    }
  };
  const reconcileComparison = async (comparison: WorkflowEvaluationComparison) => {
    if (!workflowId) return;
    const requestToken = comparisonRequestFence.current.begin(currentComparisonScope);
    setEvaluationActionPending(true);
    try {
      const response = await workflowApi.reconcileEvaluationComparison(
        workflowId,
        comparison.proposalId,
        comparison.id,
      );
      if (!comparisonRequestFence.current.isCurrent(requestToken)) return;
      setComparisonDetail(response);
      setEvaluationComparisons((current) =>
        current.map((item) => (item.id === response.comparison.id ? response.comparison : item)),
      );
    } catch (reason) {
      if (comparisonRequestFence.current.isCurrent(requestToken))
        setImprovementError(errorText(reason));
    } finally {
      if (comparisonRequestFence.current.isCurrent(requestToken)) setEvaluationActionPending(false);
    }
  };

  const hostActions = useHostHumanActions();
  const decisionsByWorkflow = new Map<string, number>();
  for (const action of hostActions.snapshot?.items ?? [])
    if (action.kind === "workflow_decision")
      decisionsByWorkflow.set(
        action.workflow.workflowId,
        (decisionsByWorkflow.get(action.workflow.workflowId) ?? 0) + 1,
      );
  const activateDisabled =
    activationState.disabled ||
    (draft?.executable.documentSchemaVersion === 5 && authoringReadiness?.readyToActivate !== true);
  const workflowStatus = !selectedWorkflow
    ? undefined
    : selectedWorkflow.runtimeEnabled === false
      ? selectedWorkflow.activeVersion
        ? `Inactive v${selectedWorkflow.activeVersion}`
        : "Needs setup"
      : selectedWorkflow.activeVersion
        ? hasUnpublishedChanges
          ? `Active v${selectedWorkflow.activeVersion} · unpublished changes`
          : `Active v${selectedWorkflow.activeVersion}`
        : "Draft";
  // One header for every tab. It used to be a six-way switch (Editor, Extract,
  // Runs, Versions, Improve, External triggers) copied into each surface, with
  // the workflow list available only on the editor.
  const workflowNav = workflowId ? (
    <HStack gap={2} vAlign="center" wrap="wrap" style={{ flex: 1, minWidth: 0 }} data-workflow-nav>
      <Button
        label="All workflows"
        size="sm"
        variant="ghost"
        onClick={() => onSelectWorkflow(undefined)}
      />
      <Heading level={3}>
        {selectedWorkflow?.title ?? draft?.executable.title ?? "Workflow"}
      </Heading>
      {workflowStatus && <Token label={workflowStatus} size="sm" />}
      <SegmentedControl
        label="Workflow view"
        size="sm"
        value={surface === "runs" ? "runs" : surface === "build" ? "build" : ""}
        onChange={(value) => setSurface(value as WorkflowSurface)}
      >
        <SegmentedControlItem value="build" label="Build" />
        <SegmentedControlItem
          value="runs"
          label={
            decisionsByWorkflow.get(workflowId)
              ? `Runs · ${decisionsByWorkflow.get(workflowId)}`
              : "Runs"
          }
        />
      </SegmentedControl>
      <DropdownMenu
        button={{
          label: "More",
          size: "sm",
          variant:
            surface === "versions" || surface === "improve" || surface === "triggers"
              ? "secondary"
              : "ghost",
        }}
        items={[
          { label: "Versions", onClick: () => setSurface("versions") },
          { label: "Improve", onClick: () => setSurface("improve") },
          { label: "External triggers", onClick: () => setSurface("triggers") },
        ]}
      />
      <StackItem size="fill" />
      {hasUnpublishedChanges || !activeVersion || selectedWorkflow?.runtimeEnabled === false ? (
        <Button
          label={activeVersion && hasUnpublishedChanges ? "Activate changes" : "Activate workflow"}
          variant="primary"
          size="sm"
          isDisabled={activateDisabled}
          tooltip={
            activationState.reason ||
            (activateDisabled
              ? "Resolve setup and isolated check blockers before activation."
              : undefined)
          }
          onClick={() => void activate()}
        />
      ) : (
        <Button
          label="Run"
          variant="primary"
          size="sm"
          icon={<Icon icon={Play} size="sm" />}
          onClick={() => {
            onSelectWorkflowRun(undefined);
            setSurface("runs");
          }}
        />
      )}
    </HStack>
  ) : (
    <HStack gap={2} vAlign="center" wrap="wrap" style={{ flex: 1 }} data-workflow-nav>
      {surface !== "build" && (
        <Button
          label="All workflows"
          size="sm"
          variant="ghost"
          onClick={() => setSurface("build")}
        />
      )}
      <Heading level={2}>{surface === "extract" ? "Create from sessions" : "Workflows"}</Heading>
      <StackItem size="fill" />
      <Button
        label="Create with agent"
        variant="primary"
        isDisabled={saving}
        onClick={() => void createWithAgent()}
      />
      <DropdownMenu
        button={{ label: "Other ways to start", variant: "secondary" }}
        items={[
          { label: "Create from sessions", onClick: () => setSurface("extract") },
          {
            label: "Start from the change-summary template",
            isDisabled: !selectedProvider || saving,
            onClick: () => void createStarter(),
          },
        ]}
        alignment="end"
      />
    </HStack>
  );

  if (authoringOpen) {
    return (
      <WorkflowAuthoringWorkspace
        approvalStore={approvalStore}
        proposalId={authoringProposalId || undefined}
        initialGoal={authoringGoal}
        selectedContext={authoringSelectionContext}
        draft={authoringDraft}
        selectedProvider={selectedProvider}
        providerInstances={providerInstances}
        profile={selectedExecutionProfile}
        sessions={sessions}
        onProposal={selectAuthoringProposal}
        onClose={closeAuthoring}
        onSaved={(id) => {
          const showSavedDraft = () => {
            closeAuthoring();
            onSelectWorkflow(id);
          };
          // Saving a proposal for the already selected workflow does not change
          // the selection key, so refresh it before remounting its editors.
          if (id === workflowId) void loadDetail(id).then(showSavedDraft);
          else showSavedDraft();
        }}
      />
    );
  }

  if (surface === "extract") {
    return (
      <VStack height="100%" gap={0}>
        <HStack gap={2} padding={3} vAlign="center">
          {workflowNav}
        </HStack>
        <Divider />
        <LayoutContent padding={4} isScrollable>
          <WorkflowExtractionPanel
            sessions={sessions}
            contexts={contexts}
            authoringTarget={extractionAuthoringTarget}
            authoringTargetError={extractionAuthoringTargetError}
            reserveExtraction={(request) => workflowApi.reserveExtraction(request)}
            startAuthoring={(extractionId, request) =>
              workflowApi.startExtractionAuthoring(extractionId, request)
            }
            readExtraction={(extractionId) => workflowApi.workflowExtraction(extractionId)}
            listExtractions={(query) => workflowApi.listExtractions(query)}
            selectedExtractionId={workflowExtractionId}
            onSelectExtraction={onSelectWorkflowExtraction}
            onOpenSession={onOpenSession}
            onOpenWorkflow={(extractedWorkflowId) => {
              onSelectWorkflow(extractedWorkflowId);
              setSurface("build");
              void loadWorkflows();
            }}
          />
        </LayoutContent>
      </VStack>
    );
  }

  if (surface === "runs") {
    return (
      <VStack height="100%" gap={0}>
        <HStack gap={2} padding={3} vAlign="center">
          {workflowNav}
        </HStack>
        <Divider />
        <StackItem size="fill">
          <HStack height="100%" gap={0}>
            <StackItem size="fill">
              <WorkflowRunsView
                workflowId={workflowId || undefined}
                workflows={workflows}
                contexts={contexts}
                providerInstances={providerInstances}
                activeInputs={activeExecutable?.inputs}
                pinnedVersion={pinnedVersion}
                selectedRunId={workflowRunId}
                onSelectRun={onSelectWorkflowRun}
                onOpenSession={onOpenSession}
              />
            </StackItem>
            <WorkspaceInspector id="workflow-attention" title="Workflow attention">
              <WorkflowAttentionPanel
                workflowId={workflowId || undefined}
                selectedRunId={workflowRunId}
                onSelectRun={onSelectWorkflowRun}
                onOpenSession={onOpenSession}
              />
            </WorkspaceInspector>
          </HStack>
        </StackItem>
      </VStack>
    );
  }

  if (surface === "triggers") {
    return (
      <VStack height="100%" gap={0}>
        <HStack gap={2} padding={3} vAlign="center">
          {workflowNav}
        </HStack>
        <Divider />
        <LayoutContent padding={4} isScrollable>
          <WorkflowExternalTriggersPanel
            workflowId={workflowId}
            activeVersion={activeVersion}
            activeExecutable={activeExecutable ?? draft?.executable}
            onOpenRun={onSelectWorkflowRun}
          />
        </LayoutContent>
      </VStack>
    );
  }

  if (surface === "versions") {
    const lastSelectionByVersion = new Map<number, WorkflowVersionSelection>();
    for (const selection of versionSelections)
      lastSelectionByVersion.set(selection.version, selection);
    return (
      <VStack height="100%" gap={0}>
        <HStack gap={2} padding={3} vAlign="center">
          {workflowNav}
          <StackItem size="fill" />
          <Button
            label="Refresh versions"
            variant="secondary"
            isDisabled={!workflowId || saving}
            onClick={() => void loadDetail(workflowId)}
          />
        </HStack>
        <Divider />
        <LayoutContent padding={4} isScrollable>
          <VStack gap={4}>
            <VStack gap={1}>
              <Heading level={2}>Version history</Heading>
              <Text type="supporting" color="secondary">
                Runs remain pinned to the immutable version and digest they started with. Rolling
                back changes the active version; it does not rewrite a draft or a past run.
              </Text>
            </VStack>
            {mutationError && (
              <Banner
                status="error"
                title="Workflow version action failed"
                description={mutationError}
              />
            )}
            {!workflowId ? (
              <EmptyState
                title="Choose a workflow"
                description="Its activated versions and rollback history will appear here."
              />
            ) : !versions.length ? (
              <EmptyState
                title="No activated versions"
                description="Activate the saved draft to create the first immutable runnable version."
              />
            ) : (
              <List hasDividers density="balanced">
                {[...versions].reverse().map((version) => {
                  const isActive = version.version === activeVersion;
                  const selection = lastSelectionByVersion.get(version.version);
                  return (
                    <ListItem
                      key={version.version}
                      label={isActive ? `Active v${version.version}` : `Past v${version.version}`}
                      description={`Draft revision ${version.sourceDraftRevision} · ${version.digest.slice(0, 12)}${
                        selection ? ` · last selected by ${selection.reason}` : ""
                      }`}
                      endContent={
                        <HStack gap={1} wrap="wrap">
                          <Button
                            label="View pinned runs"
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              setPinnedVersion(version.version);
                              setSurface("runs");
                              onSelectWorkflowRun(undefined);
                            }}
                          />
                          {!isActive && (
                            <Button
                              label={`Roll back to v${version.version}`}
                              size="sm"
                              variant="secondary"
                              isDisabled={saving}
                              onClick={() => void rollback(version.version)}
                            />
                          )}
                        </HStack>
                      }
                    />
                  );
                })}
              </List>
            )}
          </VStack>
        </LayoutContent>
      </VStack>
    );
  }

  if (surface === "improve") {
    return (
      <VStack height="100%" gap={0}>
        <HStack gap={2} padding={3} vAlign="center">
          {workflowNav}
          <StackItem size="fill" />
          <Button
            label="Refresh proposals"
            variant="secondary"
            isDisabled={!workflowId || improvementLoading}
            onClick={() => void loadImprovement(workflowId)}
          />
        </HStack>
        <Divider />
        <StackItem size="fill">
          <LayoutContent padding={4} isScrollable>
            <VStack gap={4}>
              <HStack gap={1.5} vAlign="center">
                <Icon icon={Sparkles} size="sm" color="accent" />
                <Heading level={2}>Improve workflow</Heading>
              </HStack>
              <Text type="supporting" color="secondary">
                Select durable prior runs, let an agent propose atomic changes, then review the
                structural diff before applying it to the draft. Applying never activates a version.
              </Text>
              {improvementError && (
                <Banner
                  status="error"
                  title="Workflow improvement is unavailable"
                  description={improvementError}
                />
              )}
              <WorkflowImprovementSourceSelector
                sources={improvementSourceOptions}
                selectedSources={selectedImprovementSources}
                disabled={!draft || improvementLoading}
                disabledReason={!workflowId ? "Choose a workflow first." : undefined}
                onSelectedSourcesChange={(sources) => setSelectedImprovementSources([...sources])}
              />
              <Button
                label="Analyze selected sources with agent"
                variant="secondary"
                isDisabled={
                  !draft ||
                  !selectedImprovementSources.length ||
                  !selectedProvider ||
                  !authoringContext ||
                  improvementLoading
                }
                onClick={() => void improveWithAgent()}
              />
              <Divider />
              <WorkflowImprovementProposalPanel
                proposals={improvementProposals}
                sourceSnapshots={improvementSourceSnapshots}
                selectedProposalId={selectedProposalId}
                current={{
                  draftRevision: draft?.revision ?? -1,
                  layoutRevision: draft?.layoutRevision ?? -1,
                  version: activeVersion,
                  executableDigest: activeDigest,
                }}
                disabled={!draft || improvementLoading}
                onSelectProposal={setSelectedProposalId}
                onApplyProposal={(proposal) => void applyImprovementProposal(proposal)}
              />
              <Divider />
              <WorkflowEvaluationPanel
                workflowId={workflowId || undefined}
                proposals={improvementProposals}
                evaluationCases={improvementEvaluationCases}
                replayOptions={evaluationReplayOptions}
                executionOptions={evaluationExecutionOptions}
                selectedProposalId={selectedProposalId}
                selectedCaseKey={selectedEvaluationCaseKey}
                selectedMode={selectedEvaluationMode}
                selectedReplayRunId={selectedEvaluationReplayRunId}
                selectedExecutionContextId={selectedEvaluationContextId}
                idempotencyKey={evaluationRequestId}
                job={evaluationJob}
                modeUnavailableReason={evaluationModeUnavailableReason || undefined}
                actionPending={evaluationActionPending}
                disabled={!draft || improvementLoading}
                onSelectedProposalChange={(proposalId) => {
                  setSelectedProposalId(proposalId);
                  setEvaluationJob(undefined);
                  setEvaluationModeUnavailableReason("");
                  setEvaluationRequestId(globalThis.crypto.randomUUID());
                }}
                onSelectedCaseKeyChange={(caseKey) => {
                  setSelectedEvaluationCaseKey(caseKey);
                  setEvaluationJob(undefined);
                  setEvaluationModeUnavailableReason("");
                  setEvaluationRequestId(globalThis.crypto.randomUUID());
                }}
                onSelectedModeChange={(mode) => {
                  setSelectedEvaluationMode(mode);
                  setEvaluationJob(undefined);
                  setEvaluationModeUnavailableReason("");
                  setEvaluationRequestId(globalThis.crypto.randomUUID());
                }}
                onSelectedReplayRunChange={setSelectedEvaluationReplayRunId}
                onSelectedExecutionContextChange={setSelectedEvaluationContextId}
                onStartEvaluation={(proposalId, request) =>
                  void startEvaluation(proposalId, request)
                }
                onReconcileEvaluation={(job) => void reconcileEvaluation(job)}
              />
              <Divider />
              <WorkflowEvaluationComparisonPanel
                proposals={improvementProposals}
                evaluationCases={improvementEvaluationCases}
                proposalId={selectedProposalId}
                caseKey={selectedEvaluationCaseKey}
                mode={selectedEvaluationMode}
                baselineRunId={comparisonBaselineRunId}
                candidateRunId={comparisonCandidateRunId}
                executionContextId={selectedEvaluationContextId}
                baselineRuns={comparisonReplayOptions.baseline}
                candidateRuns={comparisonReplayOptions.candidate}
                executionOptions={evaluationExecutionOptions}
                idempotencyKey={comparisonRequestId}
                comparisons={evaluationComparisons}
                detail={comparisonDetail}
                pending={evaluationActionPending}
                disabled={!draft || improvementLoading}
                onProposalChange={setSelectedProposalId}
                onCaseChange={setSelectedEvaluationCaseKey}
                onModeChange={setSelectedEvaluationMode}
                onBaselineRunChange={setComparisonBaselineRunId}
                onCandidateRunChange={setComparisonCandidateRunId}
                onExecutionContextChange={setSelectedEvaluationContextId}
                onStart={(proposalId, request) => void startComparison(proposalId, request)}
                onSelectComparison={(comparisonId) => void loadComparison(comparisonId)}
                onReconcile={(comparison) => void reconcileComparison(comparison)}
              />
            </VStack>
          </LayoutContent>
        </StackItem>
      </VStack>
    );
  }

  // Workflows home: every workflow and every draft in progress, with what is
  // waiting for you. Opening one leads to its page (Build, Runs, More).
  if (!workflowId)
    return (
      <Layout
        height="fill"
        header={
          <LayoutHeader hasDivider padding={3}>
            {workflowNav}
          </LayoutHeader>
        }
        content={
          <LayoutContent padding={4} isScrollable>
            <VStack
              gap={3}
              style={{ maxWidth: "calc(var(--spacing-12) * 18)", marginInline: "auto" }}
            >
              {(workflowListError || loadError) && (
                <Banner
                  status="error"
                  title="Workflows could not load"
                  description={workflowListError || loadError}
                  endContent={
                    <Button
                      label="Retry"
                      size="sm"
                      variant="destructive"
                      onClick={() => void loadWorkflows()}
                    />
                  }
                />
              )}
              {loading && !workflowListLoaded && (
                <Text type="supporting" color="secondary">
                  Loading workflows…
                </Text>
              )}
              {workflowListLoaded && !workflowListError && !loadError && !workflows.length && (
                <EmptyState
                  title="No workflow drafts"
                  description="Describe what you want automated and an agent drafts it with you. You review the draft before it can run."
                />
              )}
              <List hasDividers density="balanced">
                {openAuthoringProposals.map((item) => (
                  <ListItem
                    key={item.id}
                    label={item.executable?.title ?? item.goal}
                    description="Being drafted with an agent · Resume authoring"
                    onClick={() => selectAuthoringProposal(item.id)}
                  />
                ))}
                {workflows.map((item) => (
                  <ListItem
                    key={item.id}
                    label={item.title}
                    description={[
                      item.runtimeEnabled === false
                        ? item.activeVersion
                          ? `Inactive v${item.activeVersion}`
                          : "Needs setup"
                        : item.activeVersion
                          ? `Active v${item.activeVersion}`
                          : "Draft, not active yet",
                      decisionsByWorkflow.get(item.id)
                        ? `${decisionsByWorkflow.get(item.id)} waiting for you`
                        : lastRunLabel(latestRuns.get(item.id)),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                    isSelected={item.id === workflowId}
                    onClick={() => onSelectWorkflow(item.id)}
                  />
                ))}
              </List>
            </VStack>
          </LayoutContent>
        }
      />
    );

  return (
    <Layout
      height="fill"
      header={
        <LayoutHeader hasDivider padding={3}>
          {workflowNav}
        </LayoutHeader>
      }
      content={
        <LayoutContent padding={0} isScrollable={false}>
          <HStack height="100%" gap={0}>
            <StackItem size="fill">
              {draft ? (
                <WorkflowGraphEditor
                  key={draft.workflowId}
                  nodes={graph.nodes}
                  edges={graph.edges}
                  selection={selection}
                  callbacks={callbacks}
                />
              ) : (
                <EmptyState
                  title="Choose or create a workflow"
                  description="Its persisted draft graph will appear here."
                />
              )}
            </StackItem>
            <WorkspaceInspector id="workflow-authoring" title="Workflow inspector">
              <VStack gap={4}>
                <VStack gap={1}>
                  <Heading level={3}>Inspector</Heading>
                  <Text type="supporting" color="secondary">
                    {saving
                      ? "Saving…"
                      : hasUnpublishedChanges
                        ? "Draft changes have not been activated."
                        : "Draft is saved."}
                  </Text>
                </VStack>
                {loadError && (
                  <Banner
                    status="error"
                    title="This workflow could not load"
                    description={loadError}
                    endContent={
                      <Button
                        label="Retry"
                        size="sm"
                        variant="secondary"
                        onClick={() => void loadDetail(workflowId)}
                      />
                    }
                  />
                )}
                {mutationError && (
                  <Banner
                    status="error"
                    title="Workflow change was not applied"
                    description={mutationError}
                    endContent={
                      conflictedMutations ? (
                        <HStack gap={1} wrap="wrap">
                          <Button
                            label="Retry on latest draft"
                            size="sm"
                            variant="secondary"
                            isDisabled={saving}
                            onClick={() => void retryConflictedMutations()}
                          />
                          <Button
                            label="Reload draft"
                            size="sm"
                            variant="ghost"
                            isDisabled={saving}
                            onClick={() => void loadDetail(draft?.workflowId ?? workflowId)}
                          />
                        </HStack>
                      ) : undefined
                    }
                  />
                )}
                {draft?.executable.documentSchemaVersion === 5 && (
                  <>
                    <WorkflowReadinessPanel
                      readiness={authoringReadiness}
                      issues={authoringIssues}
                      onCheckCommand={async (operation, checkId) => {
                        const result = await workflowApi.scriptChecks(
                          draft.workflowId,
                          operation === "run"
                            ? { operation, expectedRevision: draft.revision }
                            : { operation, checkId: checkId!, expectedRevision: draft.revision },
                        );
                        setAuthoringReadiness(result.readiness);
                        setAuthoringIssues(result.issues);
                      }}
                    />
                  </>
                )}
                {selectedStep && !isWorkflowControlStep(selectedStep) && (
                  <WorkflowStepInspector
                    step={selectedStep}
                    executionProfiles={workflowExecutionProfiles}
                    disabled={saving}
                    onReplaceStep={(step) =>
                      mutate([{ type: "replace_step", stepId: selectedStep.id, step }])
                    }
                  />
                )}
                {executionDraft && selectedStep && isWorkflowControlStep(selectedStep) && (
                  <WorkflowControlStepInspector
                    workflowId={executionDraft.workflowId}
                    step={selectedStep}
                    draft={executionDraft}
                    documentSchemaVersion={executionDraft.executable.documentSchemaVersion}
                    disabled={saving}
                    onReplaceStep={(step) =>
                      mutate([{ type: "replace_step", stepId: selectedStep.id, step }])
                    }
                  />
                )}
                {selectedNode && executionDraft && (
                  <>
                    <Selector
                      label="Connect to"
                      placeholder="Choose a downstream step"
                      value={connectionTargetId}
                      options={connectionOptions}
                      onChange={setConnectionTargetId}
                      isDisabled={!connectionOptions.length}
                    />
                    <Button
                      label="Connect steps"
                      variant="secondary"
                      isDisabled={!connectionTargetId || saving}
                      onClick={() => {
                        callbacks.onConnect({
                          sourceId: selectedNode.id,
                          targetId: connectionTargetId,
                          label: "depends on",
                        });
                        setConnectionTargetId("");
                      }}
                    />
                    {bindingSourceStep?.outputPorts.length ? (
                      <VStack gap={2}>
                        <Divider />
                        <Heading level={4}>Typed data connection</Heading>
                        <Text type="supporting" color="secondary">
                          Data only connects a declared output to a declared input. The port ids are
                          stored with the draft, not inferred from the line on the canvas.
                        </Text>
                        <Selector
                          label="Output port"
                          placeholder="Choose an output"
                          value={effectiveBindingOutputId}
                          options={bindingSourceStep.outputPorts.map((port) => ({
                            value: port.id,
                            label: port.title,
                            description: port.id,
                          }))}
                          onChange={(value) => {
                            setBindingConnectorSelection((current) =>
                              updateWorkflowBindingConnectorSelection(
                                current,
                                currentBindingSelectionKey,
                                { outputId: value, inputId: "" },
                              ),
                            );
                          }}
                          isDisabled={saving}
                        />
                        <Selector
                          label="Target step"
                          placeholder="Choose a receiving step"
                          value={effectiveBindingTargetId}
                          options={bindingTargetOptions}
                          onChange={(value) => {
                            setBindingConnectorSelection((current) =>
                              updateWorkflowBindingConnectorSelection(
                                current,
                                currentBindingSelectionKey,
                                { targetId: value, inputId: "" },
                              ),
                            );
                          }}
                          isDisabled={saving}
                        />
                        <Selector
                          label="Input port"
                          placeholder="Choose an input"
                          value={effectiveBindingInputId}
                          options={stepOutputCompatibleInputs.map((port) => ({
                            value: port.id,
                            label: port.title,
                            description: port.id,
                          }))}
                          onChange={(value) => {
                            setBindingConnectorSelection((current) =>
                              updateWorkflowBindingConnectorSelection(
                                current,
                                currentBindingSelectionKey,
                                { inputId: value },
                              ),
                            );
                          }}
                          isDisabled={!bindingTargetStep || !effectiveBindingOutputId || saving}
                          disabledMessage="Choose a source output and receiving step with a compatible input schema."
                        />
                        <Button
                          label="Connect typed data"
                          variant="secondary"
                          isDisabled={
                            saving ||
                            !bindingTargetStep ||
                            !bindingConnectorActionState.canConnectTypedData
                          }
                          onClick={connectTypedBinding}
                        />
                      </VStack>
                    ) : (
                      <Text type="supporting" color="secondary">
                        This step has no declared output ports. Add a supported port before making a
                        typed data connection.
                      </Text>
                    )}
                    {draft && selectedStep && selectedStep.inputPorts.length ? (
                      <VStack gap={2}>
                        <Divider />
                        <Heading level={4}>Workflow input connection</Heading>
                        <Text type="supporting" color="secondary">
                          Supply this step from an explicit parent workflow input. Only ports with
                          the exact same data schema are available.
                        </Text>
                        <Selector
                          label="Parent workflow input"
                          placeholder="Choose a workflow input"
                          value={effectiveBindingWorkflowInputId}
                          options={draft.executable.inputs.map((port) => ({
                            value: port.id,
                            label: port.title,
                            description: port.id,
                          }))}
                          onChange={(value) => {
                            setBindingConnectorSelection((current) =>
                              updateWorkflowBindingConnectorSelection(
                                current,
                                currentBindingSelectionKey,
                                { workflowInputId: value, workflowInputPortId: "" },
                              ),
                            );
                          }}
                          isDisabled={saving || !draft.executable.inputs.length}
                          disabledMessage="This workflow has no parent inputs to connect."
                        />
                        <Selector
                          label="Step input port"
                          placeholder="Choose a compatible step input"
                          value={effectiveBindingWorkflowInputPortId}
                          options={workflowInputCompatibleInputs.map((port) => ({
                            value: port.id,
                            label: port.title,
                            description: port.id,
                          }))}
                          onChange={(value) => {
                            setBindingConnectorSelection((current) =>
                              updateWorkflowBindingConnectorSelection(
                                current,
                                currentBindingSelectionKey,
                                { workflowInputPortId: value },
                              ),
                            );
                          }}
                          isDisabled={saving || !selectedWorkflowInput}
                          disabledMessage="Choose a parent workflow input first."
                        />
                        <Button
                          label={
                            selectedWorkflowInputTargetBinding?.source.kind === "workflow_input"
                              ? "Reconnect workflow input"
                              : "Connect workflow input"
                          }
                          variant="secondary"
                          isDisabled={
                            saving ||
                            !selectedWorkflowInput ||
                            !bindingConnectorActionState.canConnectWorkflowInput
                          }
                          onClick={connectWorkflowInputBinding}
                        />
                      </VStack>
                    ) : null}
                  </>
                )}
                {selectedEdge && (
                  <VStack gap={3}>
                    <MetadataList title="Connection" label={{ position: "start" }}>
                      <MetadataListItem label="From">
                        {graph.nodes.find((node) => node.id === selectedEdge.sourceId)?.title ??
                          selectedEdge.sourceId}
                      </MetadataListItem>
                      <MetadataListItem label="To">
                        {graph.nodes.find((node) => node.id === selectedEdge.targetId)?.title ??
                          selectedEdge.targetId}
                      </MetadataListItem>
                      <MetadataListItem label="Type">
                        {selectedEdge.kind === "binding" ? "Typed data" : "Dependency"}
                      </MetadataListItem>
                    </MetadataList>
                    {selectedBinding?.source.kind === "step_output" && bindingSourceStep && (
                      <VStack gap={2}>
                        <Heading level={4}>Reconnect typed data</Heading>
                        <Text type="supporting" color="secondary">
                          Reconnecting keeps this binding's stable id while replacing both explicit
                          port endpoints in one revisioned draft mutation.
                        </Text>
                        <Selector
                          label="Output port"
                          value={effectiveBindingOutputId}
                          options={bindingSourceStep.outputPorts.map((port) => ({
                            value: port.id,
                            label: port.title,
                            description: port.id,
                          }))}
                          onChange={(value) => {
                            setBindingConnectorSelection((current) =>
                              updateWorkflowBindingConnectorSelection(
                                current,
                                currentBindingSelectionKey,
                                { outputId: value, inputId: "" },
                              ),
                            );
                          }}
                          isDisabled={saving}
                        />
                        <Selector
                          label="Target step"
                          value={effectiveBindingTargetId}
                          options={bindingTargetOptions}
                          onChange={(value) => {
                            setBindingConnectorSelection((current) =>
                              updateWorkflowBindingConnectorSelection(
                                current,
                                currentBindingSelectionKey,
                                { targetId: value, inputId: "" },
                              ),
                            );
                          }}
                          isDisabled={saving}
                        />
                        <Selector
                          label="Input port"
                          value={effectiveBindingInputId}
                          options={stepOutputCompatibleInputs.map((port) => ({
                            value: port.id,
                            label: port.title,
                            description: port.id,
                          }))}
                          onChange={(inputId) =>
                            setBindingConnectorSelection((current) =>
                              updateWorkflowBindingConnectorSelection(
                                current,
                                currentBindingSelectionKey,
                                { inputId },
                              ),
                            )
                          }
                          isDisabled={!bindingTargetStep || !effectiveBindingOutputId || saving}
                          disabledMessage="Choose a source output and receiving step with a compatible input schema."
                        />
                        <Button
                          label="Reconnect typed data"
                          variant="secondary"
                          isDisabled={
                            saving ||
                            !bindingTargetStep ||
                            !bindingConnectorActionState.canConnectTypedData
                          }
                          onClick={reconnectTypedBinding}
                        />
                      </VStack>
                    )}
                  </VStack>
                )}
                {!selection && (
                  <EmptyState
                    title="Select a step or connection"
                    description="Graph detail and typed connection controls appear here."
                  />
                )}
                <Divider />
                {/* A fresh draft has nothing to undo. */}
                {!!draft?.revision && (
                  <HStack gap={2} wrap="wrap">
                    <Button
                      label="Undo latest draft change"
                      variant="secondary"
                      icon={<Icon icon={RotateCcw} size="sm" />}
                      isDisabled={saving}
                      onClick={() => void undo()}
                    />
                  </HStack>
                )}
                <VStack gap={1}>
                  <HStack gap={1.5} vAlign="center">
                    <Icon icon={Bot} size="sm" color="secondary" />
                    <Heading level={4}>Change with agent</Heading>
                  </HStack>
                  <Text type="supporting" color="secondary">
                    Describe a change and an agent drafts it beside the graph. You review it before
                    saving; the authoring provider is set in Settings → Workflows.
                  </Text>
                  <Button
                    label="Author with agent"
                    variant="secondary"
                    isDisabled={!draft || saving}
                    onClick={() => void authorWithAgent()}
                  />
                  {selectedAuthoringError && (
                    <Banner
                      status="error"
                      title="Selected authoring could not start"
                      description={selectedAuthoringError}
                      endContent={
                        <Button
                          label="Reload draft"
                          size="sm"
                          variant="ghost"
                          isDisabled={saving}
                          onClick={() => {
                            setSelectedAuthoringError("");
                            void loadDetail(draft?.workflowId ?? workflowId);
                          }}
                        />
                      }
                    />
                  )}
                  {selectedAuthoringSelection && (
                    <VStack gap={2}>
                      <TextArea
                        label="Selected element objective"
                        description="The selected node or edge is validated against this draft revision before the agent session is queued."
                        value={selectedAuthoringObjective}
                        onChange={setSelectedAuthoringObjective}
                        placeholder="Describe the change you want the agent to make…"
                        rows={3}
                        maxLength={8_000}
                        isDisabled={saving}
                      />
                      {selectedAuthoringLaunch && (
                        <Banner
                          status="info"
                          title="Selected authoring queued"
                          description={selectedAuthoringLaunch}
                          endContent={
                            <Button
                              label="Reload draft and audit"
                              size="sm"
                              variant="ghost"
                              isDisabled={saving}
                              onClick={() => void loadDetail(draft?.workflowId ?? workflowId)}
                            />
                          }
                        />
                      )}
                      <Button
                        label="Edit selection with agent"
                        variant="secondary"
                        isDisabled={saving || !selectedAuthoringObjective.trim()}
                        onClick={() => void editSelectionWithAgent()}
                      />
                      <Text type="supporting" color="secondary">
                        Agent changes are revisioned draft mutations. They never activate a version.
                      </Text>
                    </VStack>
                  )}
                </VStack>
                <Collapsible trigger="Advanced" defaultIsOpen={false}>
                  <VStack gap={4}>
                    {draft?.executable.documentSchemaVersion === 5 && (
                      <WorkflowHandlersPanel
                        draft={draft}
                        disabled={saving}
                        onMutate={mutate}
                        onReload={() => loadDetail(draft.workflowId)}
                        onAuthorHandler={(handlerId, selection, objective) => {
                          setAuthoringDraft(draft);
                          setAuthoringGoal(objective);
                          setAuthoringSelectionContext({
                            handlerId,
                            selection:
                              selection?.kind === "node"
                                ? { kind: "node", nodeId: selection.id }
                                : selection?.kind === "edge"
                                  ? { kind: "edge", edgeId: selection.id }
                                  : { kind: "handler" },
                          });
                          setAuthoringOpen(true);
                        }}
                      />
                    )}
                    {draft && (
                      <MetadataList title={draft.executable.title} label={{ position: "start" }}>
                        <MetadataListItem label="Behavior revision">
                          {draft.revision}
                        </MetadataListItem>
                        <MetadataListItem label="Layout revision">
                          {draft.layoutRevision}
                        </MetadataListItem>
                        <MetadataListItem label="Active version">
                          {activeVersion ?? "Not active"}
                        </MetadataListItem>
                      </MetadataList>
                    )}
                    {executionDraft && (
                      <WorkflowControlAuthoringPanel
                        workflowId={executionDraft.workflowId}
                        workflows={workflows}
                        executable={executionDraft.executable}
                        documentSchemaVersion={executionDraft.executable.documentSchemaVersion}
                        disabled={saving}
                        onUpgrade={(mutation) => mutate([mutation])}
                        onAddStep={(step, inputSources) => {
                          try {
                            const requiredInputs = step.inputPorts.filter(
                              (port) => port.required === true,
                            );
                            const mutations = workflowControlStepAuthoringMutations({
                              executable: executionDraft.executable,
                              step,
                              inputSources,
                              bindingIds: requiredInputs.map(
                                () => `control-input-${globalThis.crypto.randomUUID()}`,
                              ),
                            });
                            const index = graph.nodes.length;
                            mutate([
                              ...mutations,
                              {
                                type: "move_step",
                                stepId: step.id,
                                x: 80 + (index % 3) * 320,
                                y: 80 + Math.floor(index / 3) * 180,
                              },
                            ]);
                            setSelection({ kind: "node", id: step.id });
                            setMutationError("");
                          } catch (reason) {
                            setMutationError(errorText(reason));
                          }
                        }}
                      />
                    )}
                    {draft && (
                      <WorkflowPrimitivesAuthoringPanel
                        key={`${draft.workflowId}:${draft.executable.documentSchemaVersion}:${selection?.kind === "node" ? selection.id : "workflow"}`}
                        draft={draft}
                        selectedStepId={selection?.kind === "node" ? selection.id : undefined}
                        disabled={saving}
                        onMutate={mutate}
                      />
                    )}
                    {draft?.executable.documentSchemaVersion === 5 && (
                      <WorkflowPrimitivesInspector
                        key={draft.workflowId}
                        workflowId={draft.workflowId}
                        executable={draft.executable}
                        activeVersion={versions.find(
                          (version) => version.version === activeVersion,
                        )}
                        onInspectRun={onSelectWorkflowRun}
                      />
                    )}
                    {draft && (
                      <WorkflowBranchJoinAuthoringPanel
                        draft={draft}
                        selectedStep={selectedV4Step}
                        disabled={saving}
                        onMutate={(mutations, stepId, isNew) => {
                          const index = graph.nodes.length;
                          mutate([
                            ...mutations,
                            ...(isNew && stepId
                              ? [
                                  {
                                    type: "move_step" as const,
                                    stepId,
                                    x: 80 + (index % 3) * 320,
                                    y: 80 + Math.floor(index / 3) * 180,
                                  },
                                ]
                              : []),
                          ]);
                          if (stepId) setSelection({ kind: "node", id: stepId });
                        }}
                      />
                    )}
                    {executionDraft && (
                      <WorkflowExternalStartNodePicker executable={executionDraft.executable} />
                    )}
                    {executionDraft && (
                      <WorkflowBrowserCaptureAuthoringPanel
                        draft={executionDraft}
                        selectedStep={selectedStep}
                        disabled={saving}
                        onMutate={(mutations, stepId, isNew) => {
                          const index = graph.nodes.length;
                          mutate([
                            ...mutations,
                            ...(isNew
                              ? [
                                  {
                                    type: "move_step" as const,
                                    stepId,
                                    x: 80 + (index % 3) * 320,
                                    y: 80 + Math.floor(index / 3) * 180,
                                  },
                                ]
                              : []),
                          ]);
                          setSelection({ kind: "node", id: stepId });
                        }}
                      />
                    )}
                    {!!draftMutations.length && (
                      <VStack gap={1}>
                        <Heading level={5}>Recent draft audit</Heading>
                        <List hasDividers density="compact">
                          {draftMutations
                            .slice(-3)
                            .reverse()
                            .map((record) => (
                              <ListItem
                                key={record.sequence}
                                label={`Revision ${record.resultRevision} · ${record.actor.kind}`}
                                description={draftMutationSummary(record)}
                              />
                            ))}
                        </List>
                      </VStack>
                    )}
                  </VStack>
                </Collapsible>
              </VStack>
            </WorkspaceInspector>
          </HStack>
        </LayoutContent>
      }
    />
  );
}
