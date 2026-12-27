import {
  type ListWorkflowExtractionsQuery,
  type ListWorkflowExtractionsResponse,
  type ReserveWorkflowExtractionRequest,
  type ReserveWorkflowExtractionResponse,
  type ResolveWorkflowExtractionContextRequest,
  type ResolveWorkflowExtractionContextResponse,
  type SubmitWorkflowExtractionDraftRequest,
  type SubmitWorkflowExtractionDraftResponse,
  type WorkflowActor,
  type WorkflowImprovementSourceSelection,
  type WorkflowImprovementSourceSnapshot,
  type WorkflowImprovementTransientContext,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import { WorkflowExtractionStoreError, type WorkflowExtractionStore } from "./extraction-store";

const STORE_ERROR_STATUS: Record<WorkflowExtractionStoreError["code"], number> = {
  extraction_invalid: 400,
  extraction_unknown: 404,
  extraction_conflict: 409,
  extraction_forbidden: 403,
  extraction_stale: 409,
  source_unknown: 404,
  target_conflict: 409,
};

function translateStoreError(error: unknown): never {
  if (error instanceof WorkflowExtractionStoreError) {
    throw Object.assign(httpError(STORE_ERROR_STATUS[error.code], error.message), {
      code: error.code,
    });
  }
  throw error;
}

function translated<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    return translateStoreError(error);
  }
}

export type WorkflowExtractionSourceAccess = (input: {
  actor: WorkflowActor;
  selection: WorkflowImprovementSourceSelection;
}) => void;

export type WorkflowExtractionSourceResolver = (
  selections: readonly WorkflowImprovementSourceSelection[],
  actor: WorkflowActor,
) =>
  | {
      snapshot: WorkflowImprovementSourceSnapshot;
      context: WorkflowImprovementTransientContext;
    }
  | Promise<{
      snapshot: WorkflowImprovementSourceSnapshot;
      context: WorkflowImprovementTransientContext;
    }>;

function selectionKey(selection: WorkflowImprovementSourceSelection) {
  return selection.kind === "session"
    ? `session:${selection.sessionId}`
    : `workflow_run:${selection.runId}`;
}

function assertSnapshotMatchesIncludedRoots(
  snapshot: WorkflowImprovementSourceSnapshot,
  included: readonly WorkflowImprovementSourceSelection[],
) {
  const expected = new Set(included.map(selectionKey));
  const actual = new Set(
    snapshot.sources.flatMap((source) => {
      if (source.kind === "session") return [`session:${source.sessionId}`];
      if (source.kind === "workflow_run") return [`workflow_run:${source.runId}`];
      if (source.kind === "event") return [`session:${source.sessionId}`];
      if (source.kind === "artifact") return [`workflow_run:${source.runId}`];
      return [] as string[];
    }),
  );
  if (
    expected.size !== actual.size ||
    [...expected].some((key) => !actual.has(key)) ||
    snapshot.provenanceState !== "resolved"
  ) {
    throw Object.assign(
      httpError(409, "Resolved source snapshot does not match the extraction's included roots."),
      { code: "extraction_source_mismatch" },
    );
  }
}

export function createWorkflowExtractionActions({
  store,
  assertLocalWritable,
  assertSourceAccess,
  resolveSources,
}: {
  store: WorkflowExtractionStore;
  assertLocalWritable: (action: string) => void;
  assertSourceAccess: WorkflowExtractionSourceAccess;
  resolveSources: WorkflowExtractionSourceResolver;
}) {
  const reserve = (
    request: ReserveWorkflowExtractionRequest,
    actor: WorkflowActor,
  ): ReserveWorkflowExtractionResponse => {
    assertLocalWritable("Reserve workflow extraction");
    return {
      extraction: translated(() => store.reserve({ ...request, requestedBy: actor })),
    };
  };

  const list = (query: ListWorkflowExtractionsQuery): ListWorkflowExtractionsResponse => ({
    extractions: translated(() => store.list(query)),
  });

  /** Trusted phase-two seam after the durable session launch has a concrete session row. */
  const bindAuthoringSession = (
    extractionId: string,
    input: {
      expectedGeneration: number;
      launchOperationId: string;
      orchestrationCapabilityId: string;
    },
  ) => {
    assertLocalWritable("Bind workflow extraction authoring session");
    return translated(() => store.bindAuthoringSession({ extractionId, ...input }));
  };

  const resolveContext = async (
    extractionId: string,
    request: ResolveWorkflowExtractionContextRequest,
    actor: WorkflowActor,
  ): Promise<ResolveWorkflowExtractionContextResponse> => {
    assertLocalWritable("Resolve workflow extraction sources");
    const extraction = translated(() => store.get(extractionId));
    if (!extraction) throw httpError(404, `Workflow extraction ${extractionId} does not exist.`);
    if (actor.kind !== "agent" || extraction.authoringSessionId !== actor.id) {
      throw Object.assign(
        httpError(403, "Only the bound authoring session may resolve extraction sources."),
        { code: "extraction_forbidden" },
      );
    }
    translated(() => store.assertAuthoringAuthority(extractionId, actor));
    for (const selection of [
      ...extraction.sourcePlan.included,
      ...extraction.sourcePlan.excluded,
    ]) {
      assertSourceAccess({ actor, selection });
    }
    // Excluded roots are deliberately never passed to the resolver.
    const resolved = await resolveSources(extraction.sourcePlan.included, actor);
    assertSnapshotMatchesIncludedRoots(resolved.snapshot, extraction.sourcePlan.included);
    const includedKeys = new Set(extraction.sourcePlan.included.map(selectionKey));
    const transientKeys = new Set(
      resolved.context.sources.map((source) => selectionKey(source.selection)),
    );
    if (
      resolved.context.ephemeral !== true ||
      transientKeys.size !== includedKeys.size ||
      [...transientKeys].some((key) => !includedKeys.has(key))
    ) {
      throw Object.assign(
        httpError(
          409,
          "Resolved transient context does not match the extraction's included roots.",
        ),
        { code: "extraction_source_mismatch" },
      );
    }
    const attached = translated(() =>
      store.attachSourceSnapshot({
        extractionId,
        expectedGeneration: request.expectedGeneration,
        snapshotId: resolved.snapshot.id,
        snapshotDigest: resolved.snapshot.digest,
        actor,
      }),
    );
    return { extraction: attached, snapshot: resolved.snapshot, context: resolved.context };
  };

  const submitDraft = (
    extractionId: string,
    request: SubmitWorkflowExtractionDraftRequest,
    actor: WorkflowActor,
  ): SubmitWorkflowExtractionDraftResponse => {
    assertLocalWritable("Submit workflow extraction draft");
    return translated(() => store.submit({ extractionId, ...request, actor }));
  };

  const get = (extractionId: string) => {
    const extraction = store.get(extractionId);
    if (!extraction) throw httpError(404, `Workflow extraction ${extractionId} does not exist.`);
    return {
      extraction,
      ...(extraction.state === "submitted"
        ? { provenance: store.getProvenance(extraction.targetWorkflowId) }
        : {}),
    };
  };

  const getForAuthoringSession = (sessionId: string) => {
    const extraction = store.getByAuthoringSession(sessionId);
    if (!extraction) {
      throw httpError(404, `No workflow extraction is bound to authoring session ${sessionId}.`);
    }
    return { extraction };
  };

  const assertAuthoringBinding = (extractionId: string, actor: WorkflowActor) =>
    translated(() => store.assertAuthoringAuthority(extractionId, actor, { allowSubmitted: true }));

  return {
    list,
    reserve,
    bindAuthoringSession,
    resolveContext,
    submitDraft,
    get,
    getForAuthoringSession,
    assertAuthoringBinding,
  };
}

export type WorkflowExtractionActions = ReturnType<typeof createWorkflowExtractionActions>;
