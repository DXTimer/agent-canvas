import { z } from "zod";
import {
  workflowScriptEnvironmentSchema,
  workflowScriptPublicationSchema,
  workflowScriptReferenceSchema,
  WORKFLOW_PRIMITIVES_CAPABILITIES,
} from "@agent-canvas/shared";
import type { WorkflowScriptRuntime } from "./script-runtime";
import {
  readWorkflowAuthoringContract,
  workflowAuthoringContractNames,
} from "./authoring-contracts";
import {
  readWorkflowAuthoringCatalog,
  workflowAuthoringCatalogEntry,
  workflowAuthoringCatalogKinds,
  type WorkflowAuthoringCatalogKind,
} from "./authoring-catalog";

export const WORKFLOW_PRIMITIVE_AUTHORING_OPERATIONS = [
  "discover",
  "contracts",
  "catalog",
  "script.publish",
  "script.read",
  "environment.declare",
  "environment.prepare",
  "script.check",
  "script.check.cancel",
  "script.check.retry",
  "handler.copy",
  "runtime.prepare",
  "trigger.sources",
  "trigger.source.prepare",
  "trigger.prepare",
] as const;
export type WorkflowPrimitiveAuthoringOperation =
  (typeof WORKFLOW_PRIMITIVE_AUTHORING_OPERATIONS)[number];
/** These operations create immutable managed assets; they do not activate a workflow. */
export function createWorkflowPrimitiveAuthoringAccess(
  scripts: WorkflowScriptRuntime,
  discovery?: {
    handlers: () => import("@agent-canvas/shared").WorkflowHandlerLibraryVersion[];
    versions: () => import("@agent-canvas/shared").WorkflowVersion[];
    connections: () => unknown[];
    runtimes?: () => unknown[];
    prepare?: (
      scopeId: string,
      operation:
        | "runtime.prepare"
        | "trigger.sources"
        | "trigger.source.prepare"
        | "trigger.prepare",
      request: Record<string, unknown>,
    ) => Promise<unknown>;
    readableScripts?: (scopeId: string) => import("@agent-canvas/shared").WorkflowScriptReference[];
    runChecks: (scopeId: string) => Promise<unknown>;
    cancelCheck: (scopeId: string, checkId: string) => unknown;
    retryCheck: (scopeId: string, checkId: string) => Promise<unknown>;
    copyHandler: (
      scopeId: string,
      request: { expectedRevision: number; stepId: string; eventType: string },
    ) => unknown;
  },
) {
  const catalog = async (kind: WorkflowAuthoringCatalogKind) => {
    const values =
      kind === "environments"
        ? await Promise.all(
            scripts
              .listEnvironments()
              .map((profile) =>
                scripts.inspectEnvironment({ id: profile.id, version: profile.version }),
              ),
          )
        : kind === "runtimes"
          ? (discovery?.runtimes?.() ?? [])
          : kind === "handlers"
            ? (discovery?.handlers().map(({ definition, ...version }) => ({
                ...version,
                inputs: definition.document.inputs,
                outputs: definition.document.outputs,
                state: definition.document.primitives.state,
                requirements: definition.requirements,
              })) ?? [])
            : kind === "reusableWorkflows"
              ? (discovery?.versions().map((version) => ({
                  reference: {
                    workflowId: version.workflowId,
                    version: version.version,
                    digest: version.digest,
                  },
                  title: version.executable.title,
                  inputs: version.executable.inputs,
                  outputs: version.executable.outputs,
                })) ?? [])
              : (discovery?.connections() ?? []);
    return values.map((value) => workflowAuthoringCatalogEntry(kind, value));
  };
  return async (
    scopeId: string,
    operation: WorkflowPrimitiveAuthoringOperation,
    request: Record<string, unknown>,
  ) => {
    if (operation === "discover")
      return {
        ...WORKFLOW_PRIMITIVES_CAPABILITIES,
        currentTime: new Date().toISOString(),
        authoring: {
          completeCapabilityVerified: false,
          contracts: workflowAuthoringContractNames,
          readContract: { operation: "contracts", request: { name: "source" } },
          contractGuidance:
            "Read named contracts separately through prepare_workflow_primitive. workflow-contract:name references mean request {name}; references with #/path mean request {name,path:'/path'}. Large contracts return sections with exact requests. All contracts are readable through these tools; no filesystem access is needed.",
          localHandlerReference: { kind: "local", id: "update-plan" },
          lifecycle:
            "Prepare every required building block before declaring readiness. runtime.prepare records and checks the runtime and inputs. trigger.sources discovers event sources; trigger.source.prepare registers a configured source; trigger.prepare registers its event policy, checks the real connection, and attaches it to this proposal. Save retains drafts and concrete blockers. Activate compiles handlers and enables the prepared runtime and triggers in one action. Publishing a handler to the library remains an explicit user action.",
          readScript: {
            operation: "script.read",
            request: {
              reference:
                "Use an exact script/harness/fixture reference from the proposal or library",
              offset: 0,
            },
            guidance:
              "Read immutable source before editing it. Follow next requests to concatenate chunks. Only this proposal's publications, its owning saved draft and the published library are readable.",
          },
        },
        catalogs: workflowAuthoringCatalogKinds.map((kind) => ({
          kind,
          read: { operation: "catalog", request: { kind } },
        })),
        catalogGuidance:
          "Read environments, handlers, reusableWorkflows, and connections with prepare_workflow_primitive operation catalog. Follow each returned read or next request. Catalog records contain exact immutable references, readiness, schemas, and non-secret connection metadata. Large records are divided into readable sections.",
        nativeRuntimes: await scripts.discoverRuntimes(),
        connectionSetup: {
          path: "/?view=sources&sourceTab=connections",
          label: "Sources → Connections → Add connection",
          guidance:
            "Use the normal host credential broker setup. A missing connection is a setup blocker; never invent a binding ID or request a secret in chat.",
        },
      };
    if (operation === "catalog") {
      const kind = z.enum(workflowAuthoringCatalogKinds).parse(request.kind);
      return readWorkflowAuthoringCatalog(await catalog(kind), request);
    }
    if (operation === "contracts") {
      return readWorkflowAuthoringContract(request);
    }
    if (
      operation === "runtime.prepare" ||
      operation === "trigger.sources" ||
      operation === "trigger.source.prepare" ||
      operation === "trigger.prepare"
    ) {
      if (!discovery?.prepare) throw new Error("Workflow preparation is unavailable on this host.");
      return discovery.prepare(scopeId, operation, request);
    }
    if (operation === "handler.copy") {
      const value = z
        .object({
          expectedRevision: z.number().int().nonnegative(),
          stepId: z.string().min(1),
          eventType: z.string().min(1),
        })
        .strict()
        .parse(request);
      if (!discovery) throw new Error("Handler copying is unavailable.");
      return discovery.copyHandler(scopeId, value);
    }
    if (operation === "script.read") {
      const { reference, offset } = z
        .object({
          reference: workflowScriptReferenceSchema,
          offset: z.number().int().nonnegative().default(0),
        })
        .strict()
        .parse(request);
      if (
        !reference.id.startsWith(`${scopeId}:`) &&
        !discovery
          ?.readableScripts?.(scopeId)
          .some((asset) => asset.id === reference.id && asset.digest === reference.digest)
      )
        throw new Error(
          "This script is outside the authoring scope. Use an asset from the owning draft or explicitly published library.",
        );
      const source = (await scripts.readScript(reference)).toString("utf8");
      return {
        reference,
        offset,
        source: source.slice(offset, offset + 1500),
        totalCharacters: source.length,
        ...(offset + 1500 < source.length
          ? { next: { operation: "script.read", request: { reference, offset: offset + 1500 } } }
          : {}),
      };
    }
    if (operation === "script.check") {
      z.object({}).strict().parse(request);
      if (!discovery) throw new Error("Isolated checks are unavailable on this daemon.");
      return discovery.runChecks(scopeId);
    }
    if (operation === "script.check.cancel" || operation === "script.check.retry") {
      const { checkId } = z
        .object({ checkId: z.string().min(1) })
        .strict()
        .parse(request);
      if (!discovery) throw new Error("Isolated checks are unavailable on this daemon.");
      return operation === "script.check.cancel"
        ? discovery.cancelCheck(scopeId, checkId)
        : discovery.retryCheck(scopeId, checkId);
    }
    if (operation === "script.publish") {
      const value = workflowScriptPublicationSchema.parse(request);
      return scripts.publish(`${scopeId}:${value.id}`, value.source, value.mediaType);
    }
    if (operation === "environment.declare") {
      const profile = workflowScriptEnvironmentSchema.parse(request);
      return scripts.publishEnvironment({ ...profile, id: `${scopeId}:${profile.id}` });
    }
    const reference = z
      .object({ id: z.string().min(1).max(256), version: z.number().int().positive() })
      .strict()
      .parse(request);
    await scripts.prepare(reference);
    return { ...reference, status: "ready" };
  };
}
