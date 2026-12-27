import { canonicalSessionEvents, canonicalAssistantOutput } from "../sessions/canonical-read-views";
import { createRuntimeTextAccumulator, type RuntimeTextAccumulator } from "../system/runtime-text";
import { randomUUID } from "node:crypto";
import type {
  AskCanvasAiRequest,
  AskCanvasAiResponse,
  AddCanvasWorkspaceMemberRequest,
  AddCanvasWorkspaceMemberResponse,
  CanvasFrameRecord,
  CanvasDocument,
  CanvasLinkRecord,
  CanvasNodeRecord,
  CanvasRecord,
  CanvasProposalRecord,
  ComposeCanvasContextRequest,
  ComposeCanvasContextResponse,
  CreateCanvasWorkspaceRequest,
  CreateCanvasWorkspaceResponse,
  FilesystemContextRecord,
  HostRecord,
  NormalizedEventRecord,
  ProjectDeploymentRecord,
  ProjectRecord,
  RunCanvasAgentTaskRequest,
  RunCanvasAgentTaskResponse,
  RuntimeEvent,
  MutateCanvasDocumentRequest,
  MutateCanvasDocumentResponse,
  SessionRecord,
  SessionReviewResponse,
  StartSessionRequest,
  StartSessionResponse,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import { stableId } from "../system/ids";
import {
  commitProposal,
  createContextualAgentTask,
  createHarnessProposal,
  getAgentTask,
  listProposalCanvasIds,
  listProposalsForTask,
  refreshContextualAgentTask,
  rejectProposal,
  updateAgentTaskStatus,
} from "./agent-tasks";
import { createCanvasNodeRunActions } from "./canvas-node-run-actions";
import { getCanvasDocument, mutateCanvasDocument } from "./canvas-document";
import { composeCanvasContextFromGraph } from "./composition-context";
import { formatContextPackageForPrompt } from "./context-package-prompt";
import {
  buildContextPackage,
  cleanupExpiredCanvasContextPackages,
  getContextPackage,
  resolveContextScope,
} from "./context-packages";
import { createGraphManager } from "./graph-manager";
import { upsertHarnessOutputFromRuntimeEvent } from "./harness-outputs";
import {
  canvasArtifactEvents,
  canvasNodeRunBelongsToSession,
  finalizedCanvasNodeRunPatch,
} from "./node-run-finalization";
import {
  createCanvas as createCanvasInStore,
  ensureDefaultCanvas as ensureDefaultCanvasInStore,
  insertCanvasArtifactNode as insertCanvasArtifactNodeInStore,
  listCanvasFrames as listCanvasFramesFromStore,
  listCanvasLinks as listCanvasLinksFromStore,
  listCanvasNodes as listCanvasNodesFromStore,
  listCanvases as listCanvasesFromStore,
  patchCanvasNodeMetadata as patchCanvasNodeMetadataInStore,
  touchCanvas,
  touchCanvasesPresentingObject,
  touchCanvasesPresentingRelation,
  type CanvasStoreDatabase,
} from "./store";

type ProjectSet = {
  projects: ProjectRecord[];
  deployments: ProjectDeploymentRecord[];
};

export function createCanvasRuntimeActions({
  db,
  canvasId,
  now,
  emitCanvasDelta,
  listSessions,
  getSession,
  listEvents,
  listContexts,
  refreshProjects,
  listHosts,
  localSessionReview,
  assertLocalWritable,
  createSession,
  contextPackageRetrievalBaseUrl,
}: {
  db: CanvasStoreDatabase;
  canvasId: string;
  now: () => string;
  emitCanvasDelta: (canvasId: string) => void;
  listSessions: () => SessionRecord[];
  getSession: (sessionId: string) => SessionRecord | undefined;
  listEvents: (sessionId?: string) => NormalizedEventRecord[];
  listContexts: () => FilesystemContextRecord[];
  refreshProjects: (contexts: FilesystemContextRecord[]) => ProjectSet;
  listHosts: () => HostRecord[];
  localSessionReview: (sessionId: string) => SessionReviewResponse;
  assertLocalWritable: (action: string) => void;
  createSession: (request: StartSessionRequest) => Promise<StartSessionResponse>;
  contextPackageRetrievalBaseUrl?: string;
}) {
  cleanupExpiredCanvasContextPackages(db, now());
  const assistantOutputBySession = new Map<string, RuntimeTextAccumulator>();
  const activeTurnBySession = new Map<string, string>();
  const ensureDefaultCanvas = () => {
    ensureDefaultCanvasInStore(db, canvasId, now());
  };

  const listCanvasNodes = (): CanvasNodeRecord[] => listCanvasNodesFromStore(db);

  const listCanvases = (): CanvasRecord[] => {
    ensureDefaultCanvas();
    return listCanvasesFromStore(db);
  };

  const listCanvasLinks = (canvas = canvasId): CanvasLinkRecord[] =>
    listCanvasLinksFromStore(db, canvas);

  const listCanvasFrames = (canvas = canvasId): CanvasFrameRecord[] =>
    listCanvasFramesFromStore(db, canvas);

  const createCanvas = (title = "Untitled canvas") => {
    const timestamp = now();
    const canvas: CanvasRecord = {
      id: randomUUID(),
      title,
      createdAt: timestamp,
      updatedAt: timestamp,
      revision: 0,
    };
    createCanvasInStore(db, canvas);
    return canvas;
  };

  const loadCanvasDocument = (canvas: string): CanvasDocument => {
    ensureDefaultCanvas();
    return getCanvasDocument(db, canvas);
  };

  const applyCanvasDocumentMutations = (
    canvas: string,
    request: MutateCanvasDocumentRequest,
  ): MutateCanvasDocumentResponse => {
    ensureDefaultCanvas();
    const result = mutateCanvasDocument(db, canvas, request, now());
    for (const affectedCanvasId of result.affectedCanvasIds) emitCanvasDelta(affectedCanvasId);
    return result;
  };

  const askCanvasAi = (canvas: string, request: AskCanvasAiRequest): AskCanvasAiResponse => {
    ensureDefaultCanvas();
    const graph = createGraphManager(db);
    const presentation = graph.getPresentation(request.sourceNodeId);
    if (!presentation?.objectId || presentation.canvasId !== canvas) {
      throw httpError(404, `Unknown canvas node: ${request.sourceNodeId}`);
    }
    const objective = request.objective.trim();
    if (!objective) throw httpError(400, "Ask AI objective is required.");
    const timestamp = now();
    const task = createContextualAgentTask(db, {
      id: randomUUID(),
      objective,
      canvasId: canvas,
      selectedObjectIds: [presentation.objectId],
      selectedPresentationIds: [presentation.id],
      createdBy: "user",
      timestamp,
    });
    const agentPresentation = graph.createPresentation({
      id: task.id,
      canvasId: canvas,
      objectId: task.id,
      kind: "card",
      x: presentation.x + 320,
      y: nextAvailablePresentationY(
        graph.listPresentations(canvas),
        presentation.x + 320,
        presentation.y,
        280,
        132,
      ),
      width: 280,
      height: 132,
      createdBy: "user",
      timestamp,
    });
    graph.createRelation({
      id: stableAgentUsesRelationId(task.id, presentation.objectId),
      sourceObjectId: task.id,
      targetObjectId: presentation.objectId,
      kind: "uses",
      status: "confirmed",
      origin: "user",
      createdBy: "user",
      timestamp,
      rationale: "User asked an agent to work with this selected canvas context.",
      metadata: { legacyPort: "green", legacyKind: "uses" },
    });
    touchCanvas(db, canvas, timestamp);
    const contextPackage = getContextPackage(db, task.contextPackageId);
    if (!contextPackage) throw httpError(500, `Missing context package: ${task.contextPackageId}`);
    emitCanvasDelta(canvas);
    return { task, contextPackage, proposals: [], agentNodeId: agentPresentation.id };
  };

  const runCanvasAgentTask = (
    taskId: string,
    request: RunCanvasAgentTaskRequest,
  ): Promise<RunCanvasAgentTaskResponse> => {
    assertLocalWritable("Canvas agent task run");
    const task = getAgentTask(db, taskId);
    if (!task) throw httpError(404, `Unknown agent task: ${taskId}`);
    if (task.status !== "ready" && task.status !== "failed") {
      throw httpError(409, `Agent task cannot run from status: ${task.status}`);
    }
    const graph = createGraphManager(db);
    const taskPresentation = graph
      .listPresentations(request.canvasId)
      .find(
        (presentation) => presentation.objectId === taskId && presentation.status === "visible",
      );
    if (!taskPresentation) {
      throw httpError(404, `Agent task is not presented on canvas: ${request.canvasId}`);
    }
    const taskObject = graph.getObject(taskId);
    if (!taskObject) throw httpError(404, `Missing agent task object: ${taskId}`);
    const objectObjective = taskObject.content?.sub;
    if (typeof objectObjective === "string" && objectObjective.trim() !== task.objective) {
      refreshContextualAgentTask(db, {
        taskId,
        objective: objectObjective.trim(),
        canvasId: request.canvasId,
        selectedObjectIds: task.scope.selectedObjectIds,
        selectedPresentationIds: task.scope.selectedPresentationIds,
        explicitExtraObjectIds: task.scope.explicitExtraObjectIds,
        scopeKind: task.scope.kind,
        timestamp: now(),
      });
    }
    const refreshedTask = getAgentTask(db, taskId)!;
    const contextPackage = getContextPackage(db, refreshedTask.contextPackageId);
    if (!contextPackage) {
      throw httpError(500, `Missing context package: ${refreshedTask.contextPackageId}`);
    }
    const composed = composeCanvasContext(request.canvasId, { sourceNodeId: taskPresentation.id });
    const fallbackContext =
      listContexts().find((context) => context.type === "repo_main") ?? listContexts()[0];
    const targetHostId = request.hostId ?? composed.hostId ?? fallbackContext?.hostId;
    const targetHost = listHosts().find((host) => host.id === targetHostId);
    const runtimeAdapter = request.runtimeAdapter ?? "claude-code";
    if (request.launchOptions?.networkAccess && runtimeAdapter !== "codex-cli") {
      throw httpError(400, "Network-only sandbox access is supported only for Codex CLI.");
    }
    if (
      request.launchOptions?.bypassPermissions &&
      (targetHost?.reachableVia !== "local" || targetHost.pairing?.state !== "paired")
    ) {
      throw httpError(
        403,
        "Permission bypass is limited to a paired local host with an approved filesystem context.",
      );
    }
    const retrievalAvailable =
      targetHost?.reachableVia === "local" &&
      (runtimeAdapter !== "codex-cli" ||
        request.launchOptions?.networkAccess === true ||
        request.launchOptions?.bypassPermissions === true);
    const retrievalUrl =
      contextPackageRetrievalBaseUrl && retrievalAvailable
        ? `${contextPackageRetrievalBaseUrl}/api/context-packages/${encodeURIComponent(contextPackage.id)}`
        : undefined;
    const startedAt = now();
    graph.updateObject({
      id: taskId,
      metadata: {
        ...(taskObject.metadata ?? {}),
        aiRun: {
          state: "starting",
          startedAt,
          runtimeAdapter,
        },
      },
      timestamp: startedAt,
    });

    return createSession({
      hostId: targetHostId,
      contextId: request.contextId ?? composed.contextId ?? fallbackContext?.id,
      projectId: request.projectId ?? composed.projectId,
      runtimeAdapter,
      providerInstanceId: request.providerInstanceId,
      contextPackageId: contextPackage.id,
      title: `Agent task: ${refreshedTask.objective}`,
      prompt: canvasAgentTaskPrompt(contextPackage, retrievalUrl),
      mode: "batch",
      launchOptions: request.launchOptions,
      worktree: { create: false },
      sourceCanvas: {
        canvasId: request.canvasId,
        sourceNodeId: taskPresentation.id,
        composedNodeIds: composed.composedNodeIds,
      },
    })
      .then((response) => {
        const sessionPresentation = graph.getPresentation(response.node.id);
        if (!sessionPresentation?.objectId) {
          throw new Error(`Harness session has no graph object: ${response.session.id}`);
        }
        const timestamp = now();
        updateAgentTaskStatus(db, taskId, "running", timestamp);
        graph.updateObject({
          id: taskId,
          metadata: {
            ...(graph.getObject(taskId)?.metadata ?? {}),
            aiRun: {
              state: "running",
              startedAt,
              runtimeAdapter: response.session.runtimeAdapter,
              sessionId: response.session.id,
              sessionNodeId: response.node.id,
            },
          },
          timestamp,
        });
        touchCanvasesPresentingObject(db, taskId, timestamp);
        emitCanvasDelta(request.canvasId);
        const currentSession = getSession(response.session.id) ?? response.session;
        if (currentSession.status === "needs_attention") {
          markCanvasAgentRun(
            listCanvasNodes().find((node) => node.id === taskPresentation.id)!,
            taskId,
            "needs_attention",
            timestamp,
            "Harness session needs attention.",
          );
        } else {
          const completedTurn = [
            ...(currentSession.runtimeSummary
              ? canonicalSessionEvents(db, response.session.id)
              : listEvents(response.session.id)),
          ]
            .reverse()
            .find(
              (event) =>
                event.type === "turn_finished" ||
                event.type === "session_finished" ||
                (event.type === "progress" && event.summary.startsWith("Turn finished")),
            );
          if (completedTurn) {
            handleCanvasRuntimeEvent({
              sessionId: response.session.id,
              providerInstanceId: request.providerInstanceId ?? response.session.runtimeAdapter,
              providerKind: response.session.runtimeAdapter,
              timestamp: completedTurn.timestamp,
              type: "turn_finished",
              stopReason: "end_turn",
            });
          }
        }
        return {
          task: getAgentTask(db, taskId)!,
          contextPackage,
          proposals: listProposalsForTask(db, taskId),
          agentNodeId: taskPresentation.id,
        };
      })
      .catch((error) => {
        const timestamp = now();
        const diagnostic = error instanceof Error ? error.message : String(error);
        updateAgentTaskStatus(db, taskId, "failed", timestamp, diagnostic);
        graph.updateObject({
          id: taskId,
          metadata: {
            ...(graph.getObject(taskId)?.metadata ?? {}),
            aiRun: { state: "failed", startedAt, finishedAt: timestamp, finalSummary: diagnostic },
          },
          timestamp,
        });
        emitCanvasDelta(request.canvasId);
        throw error;
      });
  };

  const getCanvasAgentTaskReview = (taskId: string): AskCanvasAiResponse => {
    const task = getAgentTask(db, taskId);
    if (!task) throw httpError(404, `Unknown agent task: ${taskId}`);
    const contextPackage = getContextPackage(db, task.contextPackageId);
    if (!contextPackage) {
      throw httpError(500, `Missing context package: ${task.contextPackageId}`);
    }
    const agentPresentation = createGraphManager(db)
      .listPresentations()
      .find(
        (presentation) => presentation.objectId === taskId && presentation.status === "visible",
      );
    return {
      task,
      contextPackage,
      proposals: listProposalsForTask(db, taskId),
      agentNodeId: agentPresentation?.id,
    };
  };

  const getCanvasContextPackage = (contextPackageId: string) => {
    const contextPackage = getContextPackage(db, contextPackageId);
    if (!contextPackage) throw httpError(404, `Unknown context package: ${contextPackageId}`);
    return contextPackage;
  };

  const createCanvasWorkspace = (
    canvas: string,
    request: CreateCanvasWorkspaceRequest,
  ): CreateCanvasWorkspaceResponse => {
    ensureDefaultCanvas();
    const graph = createGraphManager(db);
    const timestamp = now();
    const workspace = graph.createWorkspace({
      id: randomUUID(),
      title: request.title.trim() || "Workspace",
      objective: request.objective.trim() || request.title.trim() || "Workspace",
      createdBy: "user",
      timestamp,
    });
    const frame = graph.createPresentation({
      id: randomUUID(),
      canvasId: canvas,
      objectId: workspace.id,
      kind: "frame",
      x: request.x,
      y: request.y,
      width: request.width,
      height: request.height,
      title: workspace.title,
      color: "#9bbef0",
      createdBy: "user",
      timestamp,
    });
    touchCanvas(db, canvas, timestamp);
    emitCanvasDelta(canvas);
    return {
      workspace,
      frame: {
        id: frame.id,
        canvasId: frame.canvasId,
        objectId: frame.objectId,
        x: frame.x,
        y: frame.y,
        width: frame.width,
        height: frame.height,
        title: frame.title ?? workspace.title,
        color: frame.color ?? "#9bbef0",
      },
    };
  };

  const addCanvasWorkspaceMember = (
    canvas: string,
    request: AddCanvasWorkspaceMemberRequest,
  ): AddCanvasWorkspaceMemberResponse => {
    ensureDefaultCanvas();
    const graph = createGraphManager(db);
    const workspaceFrame = graph.getPresentation(request.workspaceFrameId);
    const nodePresentation = graph.getPresentation(request.nodeId);
    if (!workspaceFrame?.objectId || workspaceFrame.canvasId !== canvas) {
      throw httpError(404, `Unknown workspace frame: ${request.workspaceFrameId}`);
    }
    if (!nodePresentation?.objectId || nodePresentation.canvasId !== canvas) {
      throw httpError(404, `Unknown canvas node: ${request.nodeId}`);
    }
    const relation = graph.addToWorkspace({
      workspaceId: workspaceFrame.objectId,
      objectId: nodePresentation.objectId,
      createdBy: "user",
      timestamp: now(),
      rationale: "User explicitly added the object to the workspace frame.",
    });
    touchCanvasesPresentingRelation(db, workspaceFrame.objectId, nodePresentation.objectId, now());
    emitCanvasDelta(canvas);
    return { relation };
  };

  const acceptCanvasProposal = (proposalId: string): CanvasProposalRecord => {
    const proposal = commitProposal(db, proposalId, now());
    for (const affectedCanvasId of listProposalCanvasIds(db, proposalId)) {
      emitCanvasDelta(affectedCanvasId);
    }
    return proposal;
  };

  const rejectCanvasProposal = (proposalId: string): CanvasProposalRecord =>
    rejectProposal(db, proposalId, now());

  const composeCanvasContext = (
    canvas: string,
    request: ComposeCanvasContextRequest,
  ): ComposeCanvasContextResponse => {
    ensureDefaultCanvas();
    const nodes = listCanvasNodes().filter((node) => node.canvasId === canvas);
    const links = listCanvasLinks(canvas);
    const targetSessions = listSessions();
    const targetContexts = listContexts();
    const targetProjects = refreshProjects(targetContexts);
    const targetHosts = listHosts();
    const composed = composeCanvasContextFromGraph({
      canvasId: canvas,
      request,
      nodes,
      links,
      sessions: targetSessions,
      contexts: targetContexts,
      projectSet: targetProjects,
      hosts: targetHosts,
    });
    const graph = createGraphManager(db);
    const composedObjectIds = composed.composedNodeIds
      .map((nodeId) => graph.getPresentation(nodeId)?.objectId)
      .filter((objectId): objectId is string => Boolean(objectId));
    const includesExternalSource = composedObjectIds.some((objectId) => {
      const object = graph.getObject(objectId);
      return object?.referencedRecordKind === "source_item" && Boolean(object.referencedRecordId);
    });
    if (!includesExternalSource) return composed;

    const scope = resolveContextScope(db, {
      canvasId: canvas,
      selectedObjectIds: composedObjectIds,
      selectedPresentationIds: composed.composedNodeIds,
      scopeKind: "selected_subgraph",
    });
    const packageFingerprint = JSON.stringify({
      canvasId: canvas,
      sourceNodeId: request.sourceNodeId,
      objects: composedObjectIds
        .map((objectId) => {
          const object = graph.getObject(objectId)!;
          const presentation = composed.composedNodeIds
            .map((presentationId) => graph.getPresentation(presentationId))
            .find((candidate) => candidate?.objectId === objectId);
          const pinnedRevisionId =
            presentation?.metadata?.sourceRevisionPolicy === "pinned" &&
            typeof presentation.metadata.pinnedSourceRevisionId === "string"
              ? presentation.metadata.pinnedSourceRevisionId
              : undefined;
          const sourceRevisionId =
            pinnedRevisionId ??
            (object.referencedRecordKind === "source_item" && object.referencedRecordId
              ? (
                  db
                    .prepare("SELECT current_revision_id FROM source_items WHERE id = ?")
                    .get(object.referencedRecordId) as { current_revision_id?: unknown } | undefined
                )?.current_revision_id
              : undefined);
          return [object.id, object.updatedAt, sourceRevisionId ? String(sourceRevisionId) : null];
        })
        .sort(([left], [right]) => String(left).localeCompare(String(right))),
      relations: scope.relationIds
        .map((relationId) => graph.getRelation(relationId))
        .filter((relation) => Boolean(relation))
        .map((relation) => [relation!.id, relation!.updatedAt]),
    });
    const contextPackageId = `canvas-context-${stableId(packageFingerprint)}`;
    if (getContextPackage(db, contextPackageId)) return { ...composed, contextPackageId };
    buildContextPackage(db, {
      id: contextPackageId,
      objective: `Use canvas context from ${request.sourceNodeId}.`,
      scope,
      timestamp: now(),
    });
    return { ...composed, contextPackageId };
  };

  const persistCanvasNodeMetadata = (
    node: CanvasNodeRecord,
    patch: Record<string, unknown>,
  ): CanvasNodeRecord => {
    const updated = patchCanvasNodeMetadataInStore(db, node, patch, now());
    emitCanvasDelta(node.canvasId);
    if (!updated) throw httpError(404, `Unknown canvas node: ${node.id}`);
    return updated;
  };

  const insertCanvasArtifactNode = (
    canvas: string,
    sessionNode: CanvasNodeRecord,
    event: NormalizedEventRecord,
  ) => {
    insertCanvasArtifactNodeInStore(db, canvas, sessionNode, event, now());
  };

  const finalizeCanvasNodeRuns = (sessionId: string) => {
    const session = getSession(sessionId);
    if (!session || !["finished", "failed", "stopped"].includes(session.status)) return;

    const nodes = listCanvasNodes();
    const runNodes = nodes.filter((node) => canvasNodeRunBelongsToSession(node, sessionId));
    // Every session has a canvas presentation, but only canvas-launched runs
    // need finalization. Reading a normal terminal session's entire audit log
    // here blocks stop (and every other daemon request) for no resulting work.
    if (!runNodes.length) return;

    const sessionNode = nodes.find(
      (node) => node.nodeType === "session" && node.referencedRecordId === sessionId,
    );
    const events = getSession(sessionId)?.runtimeSummary ? [] : listEvents(sessionId);
    const finalEvent = [...events]
      .reverse()
      .find((event) =>
        ["session_finished", "session_failed", "session_stopped"].includes(event.type),
      );
    const review = localSessionReview(sessionId);
    const finishedAt = finalEvent?.timestamp ?? session.stoppedAt ?? now();

    for (const node of runNodes) {
      persistCanvasNodeMetadata(
        node,
        finalizedCanvasNodeRunPatch({ node, session, review, finishedAt }),
      );
      if (node.nodeType === "agent_task") {
        const taskObjectId = createGraphManager(db).getPresentation(node.id)?.objectId;
        if (taskObjectId) {
          const task = getAgentTask(db, taskObjectId);
          if (session.status !== "finished" || task?.status !== "needs_attention") {
            updateAgentTaskStatus(
              db,
              taskObjectId,
              session.status === "finished" ? "completed" : "failed",
              finishedAt,
              review.summary || undefined,
            );
          }
        }
      }

      if (sessionNode) {
        for (const event of canvasArtifactEvents(events)) {
          insertCanvasArtifactNode(node.canvasId, sessionNode, event);
        }
        emitCanvasDelta(node.canvasId);
      }
    }
  };

  const handleCanvasRuntimeEvent = (event: RuntimeEvent) => {
    const harnessOutput = upsertHarnessOutputFromRuntimeEvent(db, event);
    if (harnessOutput.changed && harnessOutput.canvasId) {
      emitCanvasDelta(harnessOutput.canvasId);
    }

    if (event.parentThreadId || (event.type === "message_chunk" && event.parentToolUseId)) return;

    const node = listCanvasNodes().find(
      (candidate) =>
        candidate.nodeType === "agent_task" &&
        canvasNodeRunBelongsToSession(candidate, event.sessionId),
    );
    if (!node) return;
    const taskObjectId = createGraphManager(db).getPresentation(node.id)?.objectId;
    if (!taskObjectId) return;
    const task = getAgentTask(db, taskObjectId);
    if (!task) return;

    const activeTurnId = activeTurnBySession.get(event.sessionId);
    if (
      event.type !== "turn_started" &&
      activeTurnId &&
      event.turnId &&
      activeTurnId !== event.turnId
    )
      return;
    if (event.type === "turn_started") {
      activeTurnBySession.set(event.sessionId, event.turnId);
      const text = createRuntimeTextAccumulator();
      text.reset(event.turnId);
      assistantOutputBySession.set(event.sessionId, text);
      markCanvasAgentRun(node, taskObjectId, "running", event.timestamp);
      return;
    }
    if (event.type === "message_chunk" && event.role === "assistant") {
      const text = assistantOutputBySession.get(event.sessionId) ?? createRuntimeTextAccumulator();
      text.add(event);
      assistantOutputBySession.set(event.sessionId, text);
      if (task.status === "needs_attention") {
        markCanvasAgentRun(node, taskObjectId, "running", event.timestamp);
      }
      return;
    }
    if (event.type === "tool_call" && task.status === "needs_attention") {
      markCanvasAgentRun(node, taskObjectId, "running", event.timestamp);
      return;
    }
    if (
      event.type === "approval_request" ||
      event.type === "user_input_request" ||
      (event.type === "session_status" && event.status === "needs_attention")
    ) {
      const diagnostic =
        event.type === "approval_request"
          ? `Harness approval required for ${event.tool}.`
          : event.type === "user_input_request"
            ? event.prompt
            : "Harness session needs attention.";
      markCanvasAgentRun(node, taskObjectId, "needs_attention", event.timestamp, diagnostic);
      return;
    }
    if (event.type === "error" && event.fatal) {
      markCanvasAgentRun(node, taskObjectId, "failed", event.timestamp, event.message);
      return;
    }
    if (event.type !== "turn_finished") return;

    const text = assistantOutputBySession.get(event.sessionId);
    text?.add(event);
    const output =
      event.assistantTextSnapshot ?? text?.text() ?? latestAssistantOutput(event.sessionId);
    assistantOutputBySession.delete(event.sessionId);
    activeTurnBySession.delete(event.sessionId);
    try {
      const proposal = createHarnessProposal(db, {
        taskId: taskObjectId,
        canvasId: node.canvasId,
        output,
        timestamp: event.timestamp,
      });
      const summary = proposal?.summary ?? "Harness completed without proposing graph changes.";
      markCanvasAgentRun(node, taskObjectId, "completed", event.timestamp, undefined, summary);
    } catch (error) {
      const diagnostic = `Harness finished, but its output was not a valid canvas proposal: ${
        error instanceof Error ? error.message : String(error)
      }`;
      markCanvasAgentRun(node, taskObjectId, "needs_attention", event.timestamp, diagnostic);
    }
  };

  const latestAssistantOutput = (sessionId: string) => {
    if (getSession(sessionId)?.runtimeSummary) return canonicalAssistantOutput(db, sessionId);
    const events = listEvents(sessionId);
    let lastTurnStart = -1;
    events.forEach((event, index) => {
      if (event.type === "progress" && event.summary === "Turn started.") lastTurnStart = index;
    });
    return events
      .slice(lastTurnStart + 1)
      .filter((event) => event.type === "message" && event.summary === "Assistant message.")
      .map((event) => event.body ?? "")
      .join("");
  };

  const markCanvasAgentRun = (
    node: CanvasNodeRecord,
    taskObjectId: string,
    status: "running" | "needs_attention" | "completed" | "failed",
    timestamp: string,
    diagnostic?: string,
    finalSummary?: string,
  ) => {
    updateAgentTaskStatus(db, taskObjectId, status, timestamp, diagnostic);
    const current = createGraphManager(db).getObject(taskObjectId);
    const aiRun = (current?.metadata?.aiRun ?? {}) as Record<string, unknown>;
    createGraphManager(db).updateObject({
      id: taskObjectId,
      metadata: {
        ...(current?.metadata ?? {}),
        aiRun: {
          ...aiRun,
          state: status === "completed" ? "finished" : status,
          ...(status === "completed" || status === "failed" ? { finishedAt: timestamp } : {}),
          ...(finalSummary ? { finalSummary } : {}),
          ...(diagnostic ? { finalSummary: diagnostic } : {}),
        },
      },
      timestamp,
    });
    touchCanvasesPresentingObject(db, taskObjectId, timestamp);
    emitCanvasDelta(node.canvasId);
  };

  const { runCanvasNode } = createCanvasNodeRunActions({
    db,
    now,
    assertLocalWritable,
    listCanvasNodes,
    composeCanvasContext,
    persistCanvasNodeMetadata,
    finalizeCanvasNodeRuns,
    createSession,
    emitCanvasDelta,
  });

  return {
    ensureDefaultCanvas,
    listCanvasNodes,
    listCanvases,
    listCanvasLinks,
    listCanvasFrames,
    createCanvas,
    loadCanvasDocument,
    applyCanvasDocumentMutations,
    askCanvasAi,
    getCanvasContextPackage,
    getCanvasAgentTaskReview,
    runCanvasAgentTask,
    createCanvasWorkspace,
    addCanvasWorkspaceMember,
    acceptCanvasProposal,
    rejectCanvasProposal,
    composeCanvasContext,
    persistCanvasNodeMetadata,
    insertCanvasArtifactNode,
    finalizeCanvasNodeRuns,
    handleCanvasRuntimeEvent,
    runCanvasNode,
  };
}

function canvasAgentTaskPrompt(
  contextPackage: NonNullable<AskCanvasAiResponse["contextPackage"]>,
  retrievalUrl?: string,
) {
  return [
    "You are the configured third-party harness for this canvas agent task. Perform the objective directly.",
    "Do not search for, start, test, or invoke another agent, harness, provider, adapter, or acceptance script.",
    "Use tools only when the objective itself explicitly requires external work. If the objective only asks for graph proposals, do not modify files or run commands; return the proposal from the supplied context.",
    "Report only work actually performed and evidence you observed. Do not claim proposed graph changes were applied.",
    "Your final response MUST be one JSON object with no markdown or surrounding prose, using this exact shape:",
    '{"summary":"what you actually did or propose","objectPatches":[{"ref":"local-name","kind":"task","title":"title","content":{},"metadata":{}}],"relationPatches":[{"sourceObjectId":"existing-object-id-or-$local-name","targetObjectId":"existing-object-id-or-$local-name","kind":"depends_on","rationale":"why"}],"membershipPatches":[]}',
    "Allowed object kinds: session, text, image, data, report, task, agent_task, host, context, workspace, view, instruction, artifact, source.",
    "Allowed relation kinds: contains, references, produced, uses, derived_from, depends_on, blocks, runs_on, assigned_to.",
    "Use $ref to point at an objectPatch from relations. Use empty arrays when proposing no graph changes.",
    "",
    `## Objective\n${contextPackage.objective}`,
    "",
    `## Context index\n${formatContextPackageForPrompt(contextPackage, { httpUrl: retrievalUrl })}`,
  ].join("\n");
}

function stableAgentUsesRelationId(agentTaskId: string, targetObjectId: string) {
  return `agent-task:${agentTaskId}:uses:${targetObjectId}`;
}

function nextAvailablePresentationY(
  presentations: { x: number; y: number; width: number; height: number }[],
  x: number,
  desiredY: number,
  width: number,
  height: number,
) {
  const gap = 24;
  let y = desiredY;
  while (
    presentations.some((presentation) =>
      rectanglesOverlap(
        { x, y, width, height },
        {
          x: presentation.x,
          y: presentation.y,
          width: presentation.width,
          height: Math.max(presentation.height, 220),
        },
      ),
    )
  ) {
    y += height + gap;
  }
  return y;
}

function rectanglesOverlap(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}
