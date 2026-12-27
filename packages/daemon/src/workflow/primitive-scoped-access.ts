import { z } from "zod";
import {
  workflowStateAddressSchema,
  workflowStateCommitSchema,
  workflowPrimitiveEventSchema,
  type WorkflowActor,
  type WorkflowApprovalSnapshot,
} from "@agent-canvas/shared";
import {
  primitiveDigest,
  WorkflowPrimitiveError,
  type WorkflowPrimitivesStore,
} from "./primitives-store";
import type { WorkflowScriptRuntime } from "./script-runtime";
import type { createContentStore } from "../external-data/content-store";

export const WORKFLOW_RUNTIME_PRIMITIVE_OPERATIONS = [
  "context",
  "state.read",
  "state.list",
  "state.history",
  "state.commit",
  "event.deliver",
  "script.publish",
  "artifact.publish",
  "artifact.list",
  "artifact.read",
  "approval.publish",
] as const;
export type WorkflowRuntimePrimitiveOperation =
  (typeof WORKFLOW_RUNTIME_PRIMITIVE_OPERATIONS)[number];
export type WorkflowPrimitiveScope = {
  workflowId: string;
  workflowVersion: number;
  runId?: string;
  key?: string;
  executionId: string;
  attemptFence: string;
  handlerFence?: string;
  snapshot?: WorkflowApprovalSnapshot;
  actor: WorkflowActor;
};

/** All runtimes use the same operations; only trusted adapters establish a scope. */
export function createWorkflowPrimitiveScopedAccess(input: {
  store: WorkflowPrimitivesStore;
  scripts: WorkflowScriptRuntime;
  blobs: Pick<ReturnType<typeof createContentStore>, "putBytes">;
}) {
  return async (
    resolveScope: () => WorkflowPrimitiveScope,
    operation: string,
    request: Record<string, unknown>,
  ): Promise<unknown> => {
    const scope = resolveScope();
    const contract = input.store.definition(scope.workflowId, scope.workflowVersion).declarations;
    const checkAddress = (raw: unknown) => {
      const address = workflowStateAddressSchema.parse(raw);
      if (
        address.workflowId !== scope.workflowId ||
        (address.scope === "run" && address.runId !== scope.runId) ||
        !contract.state.some(
          (namespace) =>
            namespace.namespace === address.namespace && namespace.scope === address.scope,
        )
      )
        throw new WorkflowPrimitiveError(
          "invalid",
          "State address is outside this attempt's pinned workflow and run scope.",
        );
      return address;
    };
    const visibleHistory = (raw: unknown) => {
      const address = checkAddress(raw);
      const frozen = scope.snapshot?.states.find(
        (state) => primitiveDigest(state.address) === primitiveDigest(address),
      );
      if (scope.snapshot && !frozen)
        throw new WorkflowPrimitiveError(
          "invalid",
          "State was not included in the approved execution snapshot.",
        );
      return input.store
        .history(address)
        .filter((record) => !frozen || record.revision <= frozen.revision);
    };
    if (operation === "context")
      return Object.fromEntries(
        Object.entries({ ...scope, declarations: contract }).filter(
          ([, value]) => value !== undefined,
        ),
      );
    if (operation === "state.read") {
      if (request.view === "current") {
        const address = checkAddress(request.address);
        if (
          scope.snapshot?.states.some(
            (state) => primitiveDigest(state.address) === primitiveDigest(address),
          )
        )
          throw new WorkflowPrimitiveError(
            "invalid",
            "Approved state must be read from its frozen revision; current reads are only for separate execution journals.",
          );
        return input.store.history(address).at(-1) ?? null;
      }
      if (request.view !== undefined && request.view !== "approved")
        throw new WorkflowPrimitiveError("invalid", "Unknown state read view.");
      return visibleHistory(request.address).at(-1) ?? null;
    }
    if (operation === "state.history") return visibleHistory(request.address);
    if (operation === "state.list") {
      if (scope.snapshot)
        return scope.snapshot.states
          .map((state) => visibleHistory(state.address).at(-1))
          .filter(Boolean);
      return input.store
        .listState(scope.workflowId, scope.runId)
        .filter(
          (record) =>
            (record.scope === "workflow" || record.runId === scope.runId) &&
            contract.state.some(
              (namespace) =>
                namespace.namespace === record.namespace && namespace.scope === record.scope,
            ),
        );
    }
    if (operation === "state.commit") {
      const commit = workflowStateCommitSchema.parse(request);
      if (commit.workflowId !== scope.workflowId || commit.acknowledge)
        throw new WorkflowPrimitiveError(
          "invalid",
          "Cross-workflow commits and runtime event acknowledgements are forbidden.",
        );
      commit.writes.forEach((write) => checkAddress(write.address));
      commit.idempotencyKey = primitiveDigest([
        scope.executionId,
        scope.attemptFence,
        commit.idempotencyKey,
      ]);
      return scope.handlerFence && scope.runId
        ? input.store.commitForHandler(
            scope.runId,
            scope.handlerFence,
            commit,
            scope.actor,
            scope.executionId,
          )
        : input.store.commit(commit, scope.actor, scope.executionId);
    }
    if (operation === "event.deliver") {
      const event = workflowPrimitiveEventSchema.parse(request);
      if (event.workflowId !== scope.workflowId)
        throw new WorkflowPrimitiveError("invalid", "Cross-workflow events are forbidden.");
      return input.store.deliver(event);
    }
    if (operation === "script.publish") {
      const value = z
        .object({
          id: z.string().min(1).max(128),
          source: z.string().max(8 * 1024 * 1024),
          mediaType: z.string().max(256).default("text/plain"),
        })
        .strict()
        .parse(request);
      const result = await input.scripts.publish(
        `${scope.runId ?? scope.workflowId}:${value.id}`,
        value.source,
        value.mediaType,
      );
      resolveScope();
      return result;
    }
    if (operation === "artifact.list" || operation === "artifact.read") {
      if (!scope.runId)
        throw new WorkflowPrimitiveError("invalid", "Artifacts require a run scope.");
      const revisions = input.store
        .listArtifacts(scope.runId)
        .filter(
          (artifact) =>
            !scope.snapshot ||
            scope.snapshot.artifacts.some(
              (approved) =>
                approved.name === artifact.name &&
                approved.revision === artifact.revision &&
                approved.digest === artifact.digest,
            ),
        );
      if (operation === "artifact.list") return revisions;
      const value = z
        .object({ name: z.string().min(1), revision: z.number().int().positive() })
        .strict()
        .parse(request);
      const artifact = revisions.find(
        (artifact) => artifact.name === value.name && artifact.revision === value.revision,
      );
      if (!artifact)
        throw new WorkflowPrimitiveError(
          "unknown",
          "Artifact revision is outside this run or its approved snapshot.",
        );
      const content = await input.scripts.readBlob(artifact.blobDigest);
      resolveScope();
      return { ...artifact, content: content.toString("utf8") };
    }
    if (operation === "artifact.publish") {
      if (!scope.runId || !scope.handlerFence)
        throw new WorkflowPrimitiveError(
          "invalid",
          "Only an active plan handler can publish artifact revisions.",
        );
      const value = z
        .object({
          name: z.string().min(1).max(128),
          expectedRevision: z.number().int().nonnegative(),
          content: z.string().max(8 * 1024 * 1024),
          mediaType: z.string().max(256).default("text/plain"),
        })
        .strict()
        .parse(request);
      const blob = await input.blobs.putBytes(
        new TextEncoder().encode(value.content),
        value.mediaType,
      );
      resolveScope();
      return input.store.publishArtifact({
        runId: scope.runId,
        name: value.name,
        expectedRevision: value.expectedRevision,
        digest: `sha256:${blob.sha256}`,
        blobDigest: blob.sha256,
        mediaType: value.mediaType,
      });
    }
    if (operation === "approval.publish") {
      if (!scope.runId || !scope.handlerFence)
        throw new WorkflowPrimitiveError(
          "invalid",
          "Only the active handler can publish its plan for approval.",
        );
      const approval = z
        .object({
          question: z.string().min(1).max(10000),
          inputs: z.record(z.string(), z.unknown()),
          states: z
            .array(
              z
                .object({
                  address: workflowStateAddressSchema,
                  revision: z.number().int().positive(),
                })
                .strict(),
            )
            .max(100),
        })
        .strict()
        .parse(request);
      approval.states.forEach((state) => checkAddress(state.address));
      return input.store.stageHandlerApproval(scope.runId, scope.handlerFence, approval);
    }
    throw new WorkflowPrimitiveError("invalid", "Unknown workflow primitive operation.");
  };
}
