import type {
  AskCanvasAiResponse,
  CanvasProposalRecord,
  RunCanvasAgentTaskRequest,
  RuntimeAdapter,
  SessionRecord,
} from "@agent-canvas/shared";
import {
  aiRunMetadata,
  aiRunState,
  runnableCanvasNode,
  stringListValue,
  stringValue,
} from "./canvasRunMetadata";
import { CANVAS_KIND_META, CANVAS_TOOL_DOTS, canvasAiRunStyle } from "./canvas-view-metadata";
import type { CanvasNode, Frame, Link } from "./types";
import { canvasSourceDetail, type CanvasSourceDetail } from "./canvas-source-model";
import { harnessOutputView } from "./harness-output-model";
import {
  DIRECTLY_EDITABLE_IMAGE_MEDIA_TYPES,
  requestManagedImageEditor,
} from "../image-editor/managed-image-editor-target";

type CanvasDetailStateOptions = {
  node?: CanvasNode | null;
  nodes: CanvasNode[];
  links: Link[];
  frames: Frame[];
  nodePosition?: { x: number; y: number };
  sessions: SessionRecord[];
  colors: Record<string, string>;
  monoFont: string;
  storeLoaded: boolean;
  composeLoading: boolean;
  composeError: string;
  askAiNodeId: string;
  askAiLoading: boolean;
  askAiError: string;
  askAiObjective: string;
  askAiReview: AskCanvasAiResponse | null;
  proposalBusyId: string;
  runLoadingId: string;
  runError: string;
  removeLink: (edgePresentationId: string) => void;
  startWithContext: (nodeId: string) => void;
  runNode: (nodeId: string) => void;
  askAi: (nodeId: string, objective: string) => void;
  setAskAiObjective: (objective: string) => void;
  updateNodePrompt: (nodeId: string, prompt: string) => void;
  updatePresentationMetadata: (nodeId: string, patch: Record<string, unknown>) => void;
  agentProviderOptions: { id: string; label: string; runtimeAdapter: RuntimeAdapter }[];
  selectedAgentProviderId: string;
  selectAgentProvider: (providerInstanceId: string) => void;
  runAgentTask: (
    taskId: string,
    providerInstanceId: string,
    runtimeAdapter: RuntimeAdapter,
    launchOptions?: RunCanvasAgentTaskRequest["launchOptions"],
  ) => void;
  acceptProposal: (proposalId: string) => void;
  rejectProposal: (proposalId: string) => void;
  addToWorkspace: (workspaceFrameId: string, nodeId: string) => void;
  openForkDialog: (sessionId: string) => void;
};

export function canvasDetailState({
  node,
  nodes,
  links,
  frames,
  nodePosition,
  sessions,
  colors: C,
  monoFont,
  storeLoaded,
  composeLoading,
  composeError,
  askAiNodeId,
  askAiLoading,
  askAiError,
  askAiObjective,
  askAiReview,
  proposalBusyId,
  runLoadingId,
  runError,
  removeLink,
  startWithContext,
  runNode,
  askAi,
  setAskAiObjective,
  updateNodePrompt,
  updatePresentationMetadata,
  agentProviderOptions,
  selectedAgentProviderId,
  selectAgentProvider,
  runAgentTask,
  acceptProposal,
  rejectProposal,
  addToWorkspace,
  openForkDialog,
}: CanvasDetailStateOptions) {
  if (!node) {
    return {
      open: false,
      title: "",
      glyph: "",
      glyphColor: "#fff",
      gs: "",
      kind: "",
      kindFg: "#fff",
      kindBg: "transparent",
      tool: "",
      toolDot: "#7a7a83",
      body: "",
      meta: "",
      isData: false,
      isImage: false,
      isAgentTask: false,
      isSource: false,
      source: null,
      harnessOutput: null,
      hasIn: false,
      hasOut: false,
      incoming: [],
      outgoing: [],
      inCount: 0,
      outCount: 0,
      noConn: true,
      composeLoading: false,
      composeError: "",
      askAiLoading: false,
      askAiError: "",
      askAiReview: null,
      imageDataUrl: "",
      imagePrompt: "",
      onImagePromptChange: () => undefined,
      canAskAgent: false,
      askAgentLabel: "",
      askAgentHelp: "",
      onAskAgent: () => undefined,
      agentObjective: "",
      onAgentObjectiveChange: () => undefined,
      askAiObjective: "",
      onAskAiObjectiveChange: () => undefined,
      askAiDisabled: true,
      askAiCursor: "not-allowed",
      askAiOpacity: ".5",
      askAiLabel: "Ask AI",
      showAskAiFooter: false,
      onAskAi: () => undefined,
      workspaceFrameTitle: "",
      addToWorkspaceDisabled: true,
      addToWorkspaceCursor: "not-allowed",
      addToWorkspaceOpacity: ".5",
      onAddToWorkspace: () => undefined,
      startWithContextDisabled: true,
      startWithContextCursor: "not-allowed",
      startWithContextOpacity: ".5",
      onStartWithContext: () => undefined,
      canRunNode: false,
      runLoading: false,
      runError: "",
      runDisabled: true,
      runCursor: "not-allowed",
      runOpacity: ".5",
      runLabel: "Run node",
      onRunNode: () => undefined,
      runState: "",
      runStateLabel: "",
      runStateFg: "#7a7a83",
      runStateBg: "#17171b",
      runSummary: "",
      runSessionId: "",
      runChangedPaths: [],
      runArtifacts: [],
      canForkSession: false,
      forkDisabled: true,
      forkCursor: "not-allowed",
      forkOpacity: ".5",
      forkTitle: "Fork session",
      onForkSession: () => undefined,
    };
  }

  const kindMeta = CANVAS_KIND_META[node.kind] || CANVAS_KIND_META.chat;
  const aiRun = aiRunMetadata(node);
  const runState = aiRunState(node);
  const runStyle = canvasAiRunStyle(C, runState);
  const runChangedPaths = stringListValue(aiRun.changedPaths);
  const runArtifacts = stringListValue(aiRun.artifacts);
  const canRunNode = runnableCanvasNode(node);
  const nodeSession = sessions.find((session) => session.id === node.referencedRecordId);
  const canForkSession = node.kind === "session" && Boolean(nodeSession);
  const forkBlocked = !canForkSession || !nodeSession?.adapterSessionId;
  const runLoading = runLoadingId === node.id;
  const isAgentTask = node.type === "agent_task";
  const sourceDetail = canvasSourceDetail(node.metadata);
  const harnessOutput = harnessOutputView(node);
  const isSource = Boolean(sourceDetail);
  const canEditManagedImage = canEditManagedImageDetail(node, sourceDetail);
  const selectedAgentProvider =
    agentProviderOptions.find((option) => option.id === selectedAgentProviderId) ??
    agentProviderOptions[0];
  const nodeAskAiReview = askAiNodeId === node.id ? askAiReview : null;
  const askAiBlocked = askAiLoading || !storeLoaded;
  const containingWorkspaceFrame = workspaceFrameContaining(nodePosition, frames);
  const addToWorkspaceBlocked = !storeLoaded || !containingWorkspaceFrame;
  const runBlocked =
    runLoading || !storeLoaded || !canRunNode || (isAgentTask && !selectedAgentProvider);
  const canAskAgent = !isAgentTask;
  const askAgentLabel = "Ask agent";
  const askAgentHelp = node.imageDataUrl
    ? "Ask the agent to propose better prompt text using this result as evidence."
    : node.type === "image"
      ? "Ask the agent to propose better prompt text before generating another image."
      : "Ask the agent to work with this node as context.";
  const askAgentObjective = node.imageDataUrl
    ? `Refine the image prompt that produced "${node.title}". Use this generated result as evidence for what to improve. Produce a new image prompt node only; do not generate an image yet.`
    : node.type === "image"
      ? `Refine this image prompt. Produce a stronger prompt as a new image prompt node only; do not generate an image yet.`
      : `Use "${node.title}" as context and propose the next useful graph change.`;
  const glyphStyle = `font-family:${monoFont}; font-size:16px; line-height:1; color:${node.glyphColor}; width:20px; display:inline-flex; align-items:center; justify-content:center;`;
  const incoming = links
    .filter((link) => link.to === node.id)
    .map((link) => {
      return {
        label: canvasEndpointLabel(link.from, nodes, frames),
        color: link.port === "green" ? C.green : C.blue,
        portLabel: link.port === "green" ? "output only" : "full context + upstream",
        onCut: () => {
          if (link.id) removeLink(link.id);
        },
      };
    });
  const outgoing = links
    .filter((link) => link.from === node.id)
    .map((link) => {
      return {
        label: canvasEndpointLabel(link.to, nodes, frames),
        color: link.port === "green" ? C.green : C.blue,
        portLabel: link.port === "green" ? "output only" : "full context + upstream",
        onCut: () => {
          if (link.id) removeLink(link.id);
        },
      };
    });

  return {
    open: true,
    title: node.title,
    glyph: node.glyph,
    glyphColor: node.glyphColor,
    gs: glyphStyle,
    kind: node.kind,
    kindFg: kindMeta.fg,
    kindBg: kindMeta.bg,
    tool: node.tool || "agent",
    toolDot: CANVAS_TOOL_DOTS[node.tool || ""] || "#7a7a83",
    body: node.sub || "—",
    meta: node.dataMeta || "",
    isData: node.type === "data",
    isImage: node.type === "image",
    isAgentTask,
    isSource,
    harnessOutput,
    source: sourceDetail
      ? {
          externalUrl: sourceDetail.externalUrl,
          revisionLabel: sourceDetail.revisionId.slice(0, 8) || "unknown",
          revisionPolicy: sourceDetail.revisionPolicy,
          newerRevisionAvailable: sourceDetail.newerRevisionAvailable,
          onRevisionPolicyChange: (policy: "follow_current" | "pinned") =>
            updatePresentationMetadata(node.id, sourceRevisionPolicyPatch(policy)),
          onImageEdit: canEditManagedImage ? () => requestManagedImageEditor(node.id) : undefined,
          rows: [
            { label: "Connection", value: sourceDetail.connectionLabel || "Unknown" },
            { label: "State", value: humanize(sourceDetail.sourceState) || "Captured" },
            { label: "Capture", value: humanize(sourceDetail.captureMode) || "Managed" },
            { label: "Sensitivity", value: sourceDetail.sensitivity || "internal" },
            { label: "Files", value: String(sourceDetail.representationCount) },
            { label: "Size", value: formatSourceBytes(sourceDetail.totalBytes) },
            { label: "Trust", value: humanize(sourceDetail.trustLevel) || "user" },
            {
              label: "Captured",
              value: formatSourceDate(sourceDetail.capturedAt),
            },
          ],
        }
      : null,
    imageDataUrl: node.imageDataUrl || "",
    imageAltText:
      typeof node.metadata?.imageAltText === "string" ? node.metadata.imageAltText : node.title,
    onImageAltTextChange: (altText: string) =>
      updatePresentationMetadata(node.id, { imageAltText: altText }),
    imagePrompt: node.sub || "",
    onImagePromptChange: (prompt: string) => updateNodePrompt(node.id, prompt),
    canAskAgent,
    askAgentLabel,
    askAgentHelp,
    onAskAgent: () => {
      if (askAiBlocked || !canAskAgent) return;
      askAi(node.id, askAgentObjective);
    },
    agentObjective: node.sub || "",
    onAgentObjectiveChange: (objective: string) => updateNodePrompt(node.id, objective),
    hasIn: incoming.length > 0,
    hasOut: outgoing.length > 0,
    incoming,
    outgoing,
    inCount: incoming.length,
    outCount: outgoing.length,
    noConn: incoming.length + outgoing.length === 0,
    composeLoading,
    composeError,
    askAiLoading: askAiLoading && askAiNodeId === node.id,
    askAiError,
    askAiObjective,
    onAskAiObjectiveChange: setAskAiObjective,
    askAiReview: reviewState(
      nodeAskAiReview,
      proposalBusyId,
      askAiLoading,
      agentProviderOptions,
      selectedAgentProviderId,
      selectAgentProvider,
      runAgentTask,
      acceptProposal,
      rejectProposal,
    ),
    askAiDisabled: askAiBlocked,
    askAiCursor: askAiBlocked ? "not-allowed" : "pointer",
    askAiOpacity: askAiBlocked ? ".55" : "1",
    askAiLabel: askAiLoading && askAiNodeId === node.id ? "Asking..." : "Ask AI",
    showAskAiFooter: false,
    onAskAi: () => {
      if (askAiBlocked) return;
      askAi(node.id, askAiObjective || `Help with ${node.title}`);
    },
    workspaceFrameTitle: containingWorkspaceFrame?.title ?? "",
    addToWorkspaceDisabled: addToWorkspaceBlocked,
    addToWorkspaceCursor: addToWorkspaceBlocked ? "not-allowed" : "pointer",
    addToWorkspaceOpacity: addToWorkspaceBlocked ? ".55" : "1",
    onAddToWorkspace: () => {
      if (containingWorkspaceFrame) addToWorkspace(containingWorkspaceFrame.id, node.id);
    },
    startWithContextDisabled: composeLoading || !storeLoaded,
    startWithContextCursor: composeLoading || !storeLoaded ? "not-allowed" : "pointer",
    startWithContextOpacity: composeLoading || !storeLoaded ? ".55" : "1",
    startWithContextLabel: isSource ? "Start with this source" : "Start with context",
    onStartWithContext: () => {
      if (!composeLoading && storeLoaded) {
        startWithContext(node.id);
      }
    },
    canRunNode,
    runLoading,
    runError,
    runDisabled: runBlocked,
    runCursor: runBlocked ? "not-allowed" : "pointer",
    runOpacity: runBlocked ? ".55" : "1",
    runLabel: runLoading
      ? "Running..."
      : isAgentTask
        ? "Run agent"
        : node.type === "image"
          ? "Generate image"
          : "Run node",
    onRunNode: () => {
      if (!runBlocked && isAgentTask) {
        runAgentTask(node.id, selectedAgentProvider!.id, selectedAgentProvider!.runtimeAdapter);
      } else if (!runBlocked) {
        runNode(node.id);
      }
    },
    runState,
    runStateLabel: runStyle.label,
    runStateFg: runStyle.fg,
    runStateBg: runStyle.bg,
    runSummary: stringValue(aiRun.finalSummary),
    runSessionId: stringValue(aiRun.sessionId),
    runChangedPaths,
    runArtifacts,
    canForkSession,
    forkDisabled: forkBlocked,
    forkCursor: forkBlocked ? "not-allowed" : "pointer",
    forkOpacity: forkBlocked ? ".55" : "1",
    forkTitle: nodeSession?.adapterSessionId ? "Fork session" : "Waiting for native session id",
    onForkSession: () => {
      if (!forkBlocked && nodeSession) openForkDialog(nodeSession.id);
    },
  };
}

export function canEditManagedImageDetail(
  node: Pick<CanvasNode, "type" | "primaryDataUrl" | "primaryMediaType" | "metadata">,
  sourceDetail: CanvasSourceDetail | undefined,
) {
  const sourceMediaType = sourceDetail?.mediaType.toLowerCase() ?? "";
  const primaryMediaType = node.primaryMediaType?.toLowerCase() ?? "";
  return (
    node.type === "image" &&
    sourceDetail?.connectionId === "system:uploads" &&
    DIRECTLY_EDITABLE_IMAGE_MEDIA_TYPES.has(sourceMediaType) &&
    DIRECTLY_EDITABLE_IMAGE_MEDIA_TYPES.has(primaryMediaType) &&
    Boolean(node.primaryDataUrl) &&
    Boolean(node.metadata?.canvasPrimaryResourceId)
  );
}

function humanize(value: string) {
  return value.replaceAll("_", " ");
}

function formatSourceBytes(bytes: number) {
  if (!bytes) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatSourceDate(value: string) {
  if (!value) return "Unknown";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function canvasEndpointLabel(id: string, nodes: CanvasNode[], frames: Frame[]) {
  return (
    nodes.find((candidate) => candidate.id === id)?.title ??
    frames.find((candidate) => candidate.id === id)?.title ??
    id
  );
}

function workspaceFrameContaining(position: { x: number; y: number } | undefined, frames: Frame[]) {
  if (!position) return undefined;
  return frames.find(
    (frame) =>
      frame.objectId &&
      position.x >= frame.x &&
      position.x <= frame.x + frame.w &&
      position.y >= frame.y &&
      position.y <= frame.y + frame.h,
  );
}

export function sourceRevisionPolicyPatch(policy: "follow_current" | "pinned") {
  return {
    sourceRevisionPolicy: policy,
    pinCurrentSourceRevision: policy === "pinned" ? true : undefined,
    pinnedSourceRevisionId: undefined,
    pinnedSourceSummary: undefined,
    pinnedSourceContentHash: undefined,
    pinnedSourceMediaType: undefined,
    pinnedSourceFileName: undefined,
  };
}

function reviewState(
  response: AskCanvasAiResponse | null,
  proposalBusyId: string,
  runLoading: boolean,
  providerOptions: { id: string; label: string; runtimeAdapter: RuntimeAdapter }[],
  selectedProviderId: string,
  selectProvider: (providerInstanceId: string) => void,
  runAgentTask: (
    taskId: string,
    providerInstanceId: string,
    runtimeAdapter: RuntimeAdapter,
    launchOptions?: RunCanvasAgentTaskRequest["launchOptions"],
  ) => void,
  acceptProposal: (proposalId: string) => void,
  rejectProposal: (proposalId: string) => void,
) {
  if (!response) return null;
  const selectedProvider =
    providerOptions.find((option) => option.id === selectedProviderId) ?? providerOptions[0];
  return {
    taskStatus: response.task.status,
    taskId: response.task.id,
    objective: response.task.objective,
    providerOptions,
    selectedProviderId: selectedProvider?.id ?? "",
    selectedRuntimeAdapter: selectedProvider?.runtimeAdapter,
    onSelectProvider: selectProvider,
    canRunTask:
      (response.task.status === "ready" || response.task.status === "failed") &&
      response.proposals.length === 0 &&
      !runLoading &&
      Boolean(selectedProvider),
    runTaskLabel: runLoading ? "Starting harness..." : "Run with harness",
    onRunTask: (launchOptions?: RunCanvasAgentTaskRequest["launchOptions"]) => {
      if (
        (response.task.status === "ready" || response.task.status === "failed") &&
        response.proposals.length === 0 &&
        !runLoading
      ) {
        if (selectedProvider) {
          runAgentTask(
            response.task.id,
            selectedProvider.id,
            selectedProvider.runtimeAdapter,
            launchOptions,
          );
        }
      }
    },
    context: {
      id: response.contextPackage.id,
      scopeKind: response.contextPackage.scope.kind,
      workspaceTitle: response.contextPackage.workspace?.title ?? "",
      workspaceObjective: response.contextPackage.workspace?.objective ?? "",
      workspaceInstructions: response.contextPackage.workspace?.instructions ?? "",
      included: response.contextPackage.includedObjects.map((object) => ({
        id: object.id,
        label: object.title || object.summary || object.id,
        kind: object.kind,
        inclusion: object.inclusion,
        delivery: object.content ? "full content" : (object.omissionReason ?? "metadata only"),
        preview: contextValuePreview(object.content),
      })),
      relations: response.contextPackage.relationSummary.map((relation) => ({
        id: relation.id,
        label: `${relation.kind}: ${relation.sourceObjectId} -> ${relation.targetObjectId}`,
      })),
      excluded: response.contextPackage.excludedObjects,
      tokenEstimate: response.contextPackage.tokenEstimate,
    },
    proposals: response.proposals.map((proposal) =>
      proposalState(proposal, proposalBusyId, acceptProposal, rejectProposal),
    ),
  };
}

function proposalState(
  proposal: CanvasProposalRecord,
  proposalBusyId: string,
  acceptProposal: (proposalId: string) => void,
  rejectProposal: (proposalId: string) => void,
) {
  const busy = proposalBusyId === proposal.id;
  const reviewable = proposal.status === "proposed" && !busy;
  return {
    id: proposal.id,
    summary: proposal.summary,
    status: proposal.status,
    busy,
    objectCount: proposal.objectPatches.length,
    relationCount: proposal.relationPatches.length + proposal.membershipPatches.length,
    objectPatches: proposal.objectPatches.map((patch) => ({
      id: patch.id,
      label: `${patch.kind}: ${patch.title || patch.id}${contextValuePreview(patch.content) ? ` · ${contextValuePreview(patch.content)}` : ""}`,
    })),
    relationPatches: [...proposal.relationPatches, ...proposal.membershipPatches].map((patch) => ({
      id: patch.id,
      label: `${patch.kind}: ${patch.sourceObjectId} -> ${patch.targetObjectId}`,
      rationale: patch.rationale ?? "",
    })),
    patchResults: proposal.patchResults ?? [],
    acceptDisabled: !reviewable,
    rejectDisabled: !reviewable,
    onAccept: () => {
      if (reviewable) acceptProposal(proposal.id);
    },
    onReject: () => {
      if (reviewable) rejectProposal(proposal.id);
    },
  };
}

function contextValuePreview(value: Record<string, unknown> | undefined) {
  if (!value) return "";
  const safeValue = Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      key.toLowerCase().includes("dataurl") ? "[embedded data omitted]" : item,
    ]),
  );
  const serialized = JSON.stringify(safeValue);
  return serialized.length > 240 ? `${serialized.slice(0, 237)}...` : serialized;
}
