import { z } from "zod";
import { workflowPreparationContracts } from "./authoring-preparation";
import webhookPolicyContract from "../../../../docs/contracts/generic-webhook-trigger-v3/herald_ingress_policy@1.schema.json";
import webhookExample from "../../../../docs/contracts/generic-webhook-trigger-v3/fixtures/github.issue.opened@1.json";
import {
  workflowPrimitiveDiscovery,
  workflowScriptCheckSchema,
  WORKFLOW_POLL_CHECK_SCENARIOS,
} from "@agent-canvas/shared";
import {
  workflowExecutableDocumentV5Schema,
  workflowLocalHandlerDefinitionSchema,
  workflowDraftMutationSchema,
} from "@agent-canvas/shared/schemas/workflow-authoring";

type JsonSchema = Record<string, any>;
const json = (schema: z.ZodType): JsonSchema => z.toJSONSchema(schema);
const reference = (name: string) => ({ $ref: `workflow-contract:${name}` });
const source = json(
  workflowExecutableDocumentV5Schema.omit({
    steps: true,
    localHandlers: true,
    primitives: true,
    scriptChecks: true,
  }),
);
Object.assign(source.properties, {
  steps: { type: "array", maxItems: 500, items: reference("step") },
  localHandlers: { type: "array", maxItems: 100, items: reference("handler") },
  primitives: reference("declarations"),
  scriptChecks: { type: "array", maxItems: 500, items: reference("scriptCheck") },
});
source.required.push("steps", "primitives");
source.description =
  "Authoring source. Polling scripts receive engine-owned schedule context described by the pollingInputs contract, including the durable actual enablement time. Script source, harnesses and fixtures are readable through script.read; their immutable references are not the source bytes.";
const handler = json(workflowLocalHandlerDefinitionSchema.omit({ document: true }));
handler.properties.document = {
  ...reference("source"),
  description:
    "Handler workflow: no nested event loops/localHandlers, schedules, or external triggers. Declare events array and workflowContext object inputs and workflowResult object output.",
};
handler.required.push("document");
const steps = Object.fromEntries(
  workflowExecutableDocumentV5Schema.shape.steps.element.options.map((schema) => [
    `step.${schema.shape.kind.value}`,
    json(schema),
  ]),
);
const mutations = (workflowDraftMutationSchema as unknown as { options: z.ZodType[] }).options;
const mutationContracts = Object.fromEntries(
  mutations.map((schema) => {
    const definition = json(schema);
    const name = `mutation.${definition.properties.type.const}`;
    if (name === "mutation.upsert_local_handler")
      definition.properties.handler = reference("handler");
    if (name === "mutation.replace_script_checks")
      definition.properties.checks = {
        type: "array",
        maxItems: 500,
        items: reference("scriptCheck"),
      };
    if (name === "mutation.add_step_v5" || name === "mutation.replace_step_v5")
      definition.properties.step = reference("step");
    return [name, definition];
  }),
);
const contracts: Record<string, JsonSchema> = {
  ...workflowPreparationContracts,
  "preparation.policy": webhookPolicyContract,
  "preparation.policyExample": {
    description:
      "Example data for a GitHub issue event. Choose the requested provider event, repository and conditions; these fixture identifiers are not configured connections. A policy is receiver configuration, not a provider adapter.",
    policy: webhookExample.policy,
    inputs: webhookExample.manifest.extract.map((field) => ({
      claimId: field.claim_id,
      inputId: field.input_id,
      type: field.type,
    })),
    identity: {
      parts: webhookExample.manifest.semantic_identity.parts,
      constraints: webhookExample.manifest.semantic_identity.constraints.all,
    },
  },
  ...workflowPrimitiveDiscovery().contracts,
  source,
  handler,
  scriptCheck: json(workflowScriptCheckSchema),
  pollingCheckScenarios: WORKFLOW_POLL_CHECK_SCENARIOS,
  pollingInputs: {
    description:
      "Polling scripts receive authored inputs plus engine-owned workflow and state fields. The authored inputs cannot override these fields.",
    workflow: {
      workflowId: "Owning workflow identity",
      scheduleId: "Owning schedule identity",
      attempt: "Monotonically increasing polling attempt",
      dueAt: "Scheduled time of this attempt; it can precede actual process start after downtime",
      enabledAt:
        "Persisted first enablement time of this schedule, unchanged by retries, restarts, version updates, pause/resume or restore. Null only for legacy schedules whose enablement was not recorded; require an explicit initialization policy in that case.",
    },
    initialization:
      "For only-new-changes policies, initialize from workflow.enabledAt. Do not bake an authoring-time date into schedule inputs. Test delayed activation separately from delayed first polling and preserve the stored cursor afterwards.",
  },
  runtimeCalls: {
    description:
      "Fixture primitiveCalls entries must use the same operation and request shape as live scripts. Report traces from the fixture adapter, not invented success flags.",
    examples: [
      { operation: "context", request: {} },
      {
        operation: "state.read",
        request: {
          address: {
            workflowId: "from-context",
            scope: "workflow",
            namespace: "declared-journal",
            key: "execution-key",
          },
          view: "current",
        },
      },
      {
        operation: "state.commit",
        request: {
          workflowId: "from-context",
          idempotencyKey: "stable-logical-write",
          writes: [
            {
              address: {
                workflowId: "from-context",
                scope: "workflow",
                namespace: "declared-journal",
                key: "execution-key",
              },
              expectedRevision: 0,
              value: { status: "prepared" },
            },
          ],
          emit: [],
        },
      },
    ],
    response: {
      context:
        "workflowId, workflowVersion, runId, key, executionId, attemptFence, optional snapshot, declarations",
      "state.read":
        "State record (flat address fields, revision, value, digest, updatedAt), or null",
      "state.commit":
        "Immutable commit receipt. Read the declared record again when you need its new revision.",
    },
  },
  step: { oneOf: Object.keys(steps).map(reference) },
  ...steps,
  mutations: { oneOf: Object.keys(mutationContracts).map(reference) },
  ...mutationContracts,
};
const escapePointer = (value: string) => value.replaceAll("~", "~0").replaceAll("/", "~1");
export const workflowAuthoringContractNames = Object.keys(contracts);

/** Bounded responses stay directly readable in harnesses that spill large tool results to files. */
export function readWorkflowAuthoringContract(request: unknown) {
  const { name, path } = z
    .object({ name: z.string().min(1), path: z.string().max(2000).default("") })
    .strict()
    .parse(request);
  let value: unknown = contracts[name];
  if (!value)
    throw new Error(`Unknown contract. Choose: ${workflowAuthoringContractNames.join(", ")}`);
  if (path && !path.startsWith("/"))
    throw new Error("Contract paths are JSON pointers starting with /.");
  for (const segment of path.split("/").slice(1)) {
    const key = segment.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key))
      throw new Error("Contract path does not exist. Read its parent first.");
    value = (value as Record<string, unknown>)[key];
  }
  const sections: Array<{ path: string; read: { name: string; path: string } }> = [];
  const compact = (node: unknown, pointer: string): unknown => {
    if (JSON.stringify(node).length <= 2500 || !node || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map((child, i) => part(child, `${pointer}/${i}`));
    return Object.fromEntries(
      Object.entries(node).map(([key, child]) => [
        key,
        part(child, `${pointer}/${escapePointer(key)}`),
      ]),
    );
  };
  const part = (node: unknown, pointer: string): unknown => {
    if (JSON.stringify(node).length <= 2500) return node;
    sections.push({ path: pointer, read: { name, path: pointer } });
    return { $ref: `workflow-contract:${name}#${pointer}` };
  };
  const schema = JSON.stringify(value).length <= 10_000 ? value : compact(value, path);
  return { name, path, schema, ...(sections.length ? { sections } : {}) };
}
