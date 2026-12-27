import type { RuntimeAdapter } from "./runtime";
import type { SessionLaunchOptions } from "./sessions";

export type CanvasNodeType =
  | "session"
  | "harness_output"
  | "text"
  | "image"
  | "data"
  | "report"
  | "task"
  | "agent_task"
  | "source"
  | "host"
  | "context";

export type CanvasNodeRecord = {
  id: string;
  canvasId: string;
  nodeType: CanvasNodeType;
  referencedRecordId?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  content?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  shapeType?: string;
  tldrawShapeId?: string;
};

export type CanvasGraphNodeRecord = CanvasNodeRecord;

export type CanvasPort = "green" | "blue";

export type CanvasLinkKind =
  | "depends_on"
  | "spawned"
  | "follows_up"
  | "produced"
  | "uses"
  | "blocks"
  | "references"
  | "belongs_to"
  | "runs_on";

export type CanvasLinkStyle = "solid" | "dashed" | "dotted";
export type CanvasLinkRouting = "arc" | "straight" | "elbow";

export type CanvasLinkRecord = {
  id: string;
  canvasId: string;
  from: string;
  to: string;
  port: CanvasPort;
  kind: CanvasLinkKind;
  style?: CanvasLinkStyle;
  routing?: CanvasLinkRouting;
  tldrawShapeId?: string;
};

export type CanvasFrameRecord = {
  id: string;
  canvasId: string;
  objectId?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  title: string;
  color: string;
  tldrawShapeId?: string;
};

export type CanvasRecord = {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  revision?: number;
};

export type CanvasObjectKind =
  | CanvasNodeType
  | "agent_task"
  | "workspace"
  | "view"
  | "instruction"
  | "artifact"
  | "source";

export type CanvasObjectStatus = "active" | "archived";

export type CanvasObjectRecord = {
  id: string;
  kind: CanvasObjectKind;
  title?: string;
  referencedRecordKind?: string;
  referencedRecordId?: string;
  content?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  status: CanvasObjectStatus;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string;
};

export type CanvasRelationKind =
  | "contains"
  | "references"
  | "produced"
  | "uses"
  | "derived_from"
  | "depends_on"
  | "blocks"
  | "runs_on"
  | "assigned_to";

export type CanvasRelationStatus = "proposed" | "confirmed" | "rejected" | "archived";
export type CanvasRelationOrigin = "user" | "agent" | "inference" | "layout";

export type CanvasRelationRecord = {
  id: string;
  sourceObjectId: string;
  targetObjectId: string;
  kind: CanvasRelationKind;
  status: CanvasRelationStatus;
  origin: CanvasRelationOrigin;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  rationale?: string;
  metadata?: Record<string, unknown>;
};

export type CanvasPresentationKind = "card" | "frame" | "view";
export type CanvasPresentationStatus = "visible" | "archived";

export type CanvasPresentationRecord = {
  id: string;
  canvasId: string;
  objectId?: string;
  kind: CanvasPresentationKind;
  shapeType?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  parentPresentationId?: string;
  stackingIndex?: string;
  title?: string;
  color?: string;
  metadata?: Record<string, unknown>;
  status: CanvasPresentationStatus;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

export type CanvasEdgePresentationStatus = "visible" | "archived";

/**
 * The visual, per-canvas representation of a durable semantic relation.
 *
 * A relation may have more than one edge presentation when either endpoint has
 * multiple presentations. Keeping this record separate from CanvasRelationRecord
 * prevents arrow bends, anchors, and styling on one canvas from changing another.
 */
export type CanvasEdgePresentationRecord = {
  id: string;
  canvasId: string;
  relationId: string;
  sourcePresentationId: string;
  targetPresentationId: string;
  port: CanvasPort;
  style: CanvasLinkStyle;
  routing: CanvasLinkRouting;
  arrowProps?: Record<string, unknown>;
  status: CanvasEdgePresentationStatus;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

export type CanvasDocument = {
  canvas: CanvasRecord;
  revision: number;
  objects: CanvasObjectRecord[];
  relations: CanvasRelationRecord[];
  presentations: CanvasPresentationRecord[];
  edgePresentations: CanvasEdgePresentationRecord[];
};

export type CanvasDocumentMutation =
  | {
      type: "createObject";
      object: Omit<CanvasObjectRecord, "createdBy" | "createdAt" | "updatedAt" | "archivedAt">;
    }
  | {
      type: "updateObject";
      id: string;
      patch: Partial<
        Pick<
          CanvasObjectRecord,
          | "kind"
          | "title"
          | "referencedRecordKind"
          | "referencedRecordId"
          | "content"
          | "metadata"
          | "status"
        >
      >;
    }
  | { type: "archiveObject"; id: string }
  | {
      type: "createRelation";
      relation: Omit<CanvasRelationRecord, "createdBy" | "createdAt" | "updatedAt">;
    }
  | {
      type: "updateRelation";
      id: string;
      patch: Partial<
        Pick<
          CanvasRelationRecord,
          | "sourceObjectId"
          | "targetObjectId"
          | "kind"
          | "status"
          | "origin"
          | "rationale"
          | "metadata"
        >
      >;
    }
  | { type: "archiveRelation"; id: string }
  | {
      type: "createPresentation";
      presentation: Omit<CanvasPresentationRecord, "createdBy" | "createdAt" | "updatedAt">;
    }
  | {
      type: "updatePresentation";
      id: string;
      patch: Partial<
        Pick<
          CanvasPresentationRecord,
          | "objectId"
          | "kind"
          | "shapeType"
          | "x"
          | "y"
          | "width"
          | "height"
          | "rotation"
          | "stackingIndex"
          | "title"
          | "color"
          | "metadata"
          | "status"
        >
      > & { parentPresentationId?: string | null };
    }
  | { type: "deletePresentation"; id: string }
  | {
      type: "createEdgePresentation";
      edgePresentation: Omit<CanvasEdgePresentationRecord, "createdBy" | "createdAt" | "updatedAt">;
    }
  | {
      type: "updateEdgePresentation";
      id: string;
      patch: Partial<
        Pick<
          CanvasEdgePresentationRecord,
          | "relationId"
          | "sourcePresentationId"
          | "targetPresentationId"
          | "port"
          | "style"
          | "routing"
          | "arrowProps"
          | "status"
        >
      >;
    }
  | { type: "deleteEdgePresentation"; id: string };

export type MutateCanvasDocumentRequest = {
  canvasId: string;
  expectedRevision: number;
  idempotencyKey: string;
  mutations: CanvasDocumentMutation[];
};

export type MutateCanvasDocumentResponse = {
  document: CanvasDocument;
  appliedIdempotencyKey: string;
  replayed: boolean;
  affectedCanvasIds: string[];
};

export type WorkspaceRecord = {
  id: string;
  title: string;
  objective: string;
  status: string;
  instructions?: string;
  contextPolicy?: Record<string, unknown>;
  permissions?: Record<string, unknown>;
  defaultAgentPolicy?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

export type CanvasContextScopeKind =
  | "selected_object"
  | "direct_neighbors"
  | "provenance_chain"
  | "branch"
  | "workspace"
  | "selected_subgraph"
  | "whole_canvas";

export type ResolvedCanvasContextScope = {
  kind: CanvasContextScopeKind;
  canvasId?: string;
  rootObjectId?: string;
  selectedObjectIds: string[];
  selectedPresentationIds?: string[];
  candidateRelatedObjectIds: string[];
  workspaceId?: string;
  explicitExtraObjectIds: string[];
  excludedObjectIds: string[];
  relationIds: string[];
};

export type CanvasContextPackageObject = {
  id: string;
  kind: CanvasObjectKind;
  title?: string;
  summary?: string;
  content?: Record<string, unknown>;
  retrievalHandle?: string;
  omissionReason?: string;
  inclusion: "selected" | "workspace" | "related" | "extra";
};

export type CanvasContextPackageRelation = {
  id: string;
  sourceObjectId: string;
  targetObjectId: string;
  kind: CanvasRelationKind;
  status: CanvasRelationStatus;
  origin: CanvasRelationOrigin;
  rationale?: string;
};

export type CanvasContextPackageRecord = {
  id: string;
  scope: ResolvedCanvasContextScope;
  objective: string;
  selectedObjects: CanvasContextPackageObject[];
  includedObjects: CanvasContextPackageObject[];
  relationSummary: CanvasContextPackageRelation[];
  workspace?: Pick<WorkspaceRecord, "id" | "title" | "objective" | "instructions">;
  excludedObjects: { id: string; reason: string }[];
  permissions?: Record<string, unknown>;
  tokenEstimate: number;
  createdAt: string;
};

export type CanvasAgentTaskStatus =
  | "created"
  | "building_context"
  | "ready"
  | "running"
  | "needs_attention"
  | "completed"
  | "failed"
  | "cancelled"
  | "archived";

export type CanvasAgentTaskRecord = {
  id: string;
  workspaceId?: string;
  scope: ResolvedCanvasContextScope;
  objective: string;
  status: CanvasAgentTaskStatus;
  contextPackageId: string;
  agentKind: "unconfigured";
  permissions?: Record<string, unknown>;
  diagnostic?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

export type CanvasProposalStatus = "proposed" | "accepted" | "rejected" | "partially_accepted";

export type CanvasProposalObjectPatch = {
  id: string;
  kind: CanvasObjectKind;
  title?: string;
  content?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  presentation?: {
    canvasId: string;
    x: number;
    y: number;
    width: number;
    height: number;
  };
};

export type CanvasProposalRelationPatch = {
  id: string;
  sourceObjectId: string;
  targetObjectId: string;
  kind: CanvasRelationKind;
  rationale?: string;
};

export type CanvasProposalRecord = {
  id: string;
  agentTaskId: string;
  status: CanvasProposalStatus;
  summary: string;
  objectPatches: CanvasProposalObjectPatch[];
  relationPatches: CanvasProposalRelationPatch[];
  membershipPatches: CanvasProposalRelationPatch[];
  presentationHints?: Record<string, unknown>;
  patchResults?: { patchId: string; status: "accepted" | "failed"; reason?: string }[];
  createdAt: string;
  reviewedAt?: string;
};

export type AskCanvasAiRequest = {
  sourceNodeId: string;
  objective: string;
};

export type AskCanvasAiResponse = {
  task: CanvasAgentTaskRecord;
  contextPackage: CanvasContextPackageRecord;
  proposals: CanvasProposalRecord[];
  agentNodeId?: string;
};

export type RunCanvasAgentTaskRequest = {
  canvasId: string;
  runtimeAdapter?: RuntimeAdapter;
  providerInstanceId?: string;
  hostId?: string;
  contextId?: string;
  projectId?: string;
  launchOptions?: Pick<SessionLaunchOptions, "bypassPermissions" | "networkAccess">;
};

export type RunCanvasAgentTaskResponse = AskCanvasAiResponse;

export type CreateCanvasWorkspaceRequest = {
  title: string;
  objective: string;
  x: number;
  y: number;
  width: number;
  height: number;
};

export type CreateCanvasWorkspaceResponse = {
  workspace: WorkspaceRecord;
  frame: CanvasFrameRecord;
};

export type AddCanvasWorkspaceMemberRequest = {
  workspaceFrameId: string;
  nodeId: string;
};

export type AddCanvasWorkspaceMemberResponse = {
  relation: CanvasRelationRecord;
};

export type SaveCanvasGraphRequest = {
  canvasId: string;
  expectedRevision?: number;
  nodes?: CanvasGraphNodeRecord[];
  links?: CanvasLinkRecord[];
  frames?: CanvasFrameRecord[];
  deletes?: { nodes?: string[]; links?: string[]; frames?: string[] };
};

export type ComposeCanvasContextRequest = {
  sourceNodeId: string;
};

export type ComposeCanvasContextResponse = {
  canvasId: string;
  sourceNodeId: string;
  composedNodeIds: string[];
  contextPackageId?: string;
  prompt: string;
  hostId?: string;
  contextId?: string;
  projectId?: string;
  warnings: string[];
};

export type RunCanvasNodeRequest = {
  runtimeAdapter?: RuntimeAdapter;
  hostId?: string;
  contextId?: string;
  projectId?: string;
  prompt?: string;
  worktree?: { create: boolean; branch?: string };
};
