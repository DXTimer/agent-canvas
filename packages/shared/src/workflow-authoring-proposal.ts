import type { RuntimeAdapter } from "./runtime";
import type {
  WorkflowAuthoredExecutableDocument,
  WorkflowDraftMutation,
  WorkflowLayout,
  WorkflowValidationIssue,
} from "./workflow-authoring";

export type WorkflowAuthoringProposal = {
  id: string;
  goal: string;
  hostId: string;
  runtimeAdapter: RuntimeAdapter;
  providerInstanceId: string;
  workflowId?: string;
  baseRevision?: number;
  baseLayoutRevision?: number;
  sessionId?: string;
  launchOperationId?: string;
  revision: number;
  executable?: WorkflowAuthoredExecutableDocument;
  layout?: WorkflowLayout;
  mutations: WorkflowDraftMutation[];
  issues: WorkflowValidationIssue[];
  readiness?: import("./workflow-script-check").WorkflowAuthoringReadiness;
  handlerReferences?: Array<{
    title: string;
    reference: import("./workflow-primitives-document").WorkflowHandlerSourceReference;
  }>;
  savedWorkflowId?: string;
  createdAt: string;
  updatedAt: string;
};

export type CreateWorkflowAuthoringProposalRequest = {
  goal: string;
  hostId: string;
  runtimeAdapter: RuntimeAdapter;
  providerInstanceId: string;
  workflowId?: string;
  expectedRevision?: number;
  expectedLayoutRevision?: number;
};

export type UpdateWorkflowAuthoringProposalRequest = {
  expectedRevision: number;
  executable?: WorkflowAuthoredExecutableDocument;
  layout?: WorkflowLayout;
  mutations?: WorkflowDraftMutation[];
};

export type SaveWorkflowAuthoringProposalRequest = { expectedRevision: number };
export type LaunchWorkflowAuthoringProposalRequest = { idempotencyKey: string };
