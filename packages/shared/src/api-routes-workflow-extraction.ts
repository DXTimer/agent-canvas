import { defineRoute } from "./api-routes";
import type {
  ListWorkflowExtractionsQuery,
  ListWorkflowExtractionsResponse,
  ReserveWorkflowExtractionRequest,
  ReserveWorkflowExtractionResponse,
  StartWorkflowExtractionAuthoringRequest,
  StartWorkflowExtractionAuthoringResponse,
  WorkflowExtractionJob,
  WorkflowExtractionProvenance,
} from "./workflow-extraction";

export const WORKFLOW_EXTRACTION_ROUTES = {
  list: defineRoute<void, ListWorkflowExtractionsQuery, void, ListWorkflowExtractionsResponse>(
    "GET",
    "/api/workflow-extractions",
  ),
  reserve: defineRoute<
    void,
    void,
    ReserveWorkflowExtractionRequest,
    ReserveWorkflowExtractionResponse
  >("POST", "/api/workflow-extractions"),
  get: defineRoute<
    { extractionId: string },
    void,
    void,
    { extraction: WorkflowExtractionJob; provenance?: WorkflowExtractionProvenance }
  >("GET", "/api/workflow-extractions/:extractionId"),
  startAuthoring: defineRoute<
    { extractionId: string },
    void,
    StartWorkflowExtractionAuthoringRequest,
    StartWorkflowExtractionAuthoringResponse
  >("POST", "/api/workflow-extractions/:extractionId/authoring"),
} as const;
