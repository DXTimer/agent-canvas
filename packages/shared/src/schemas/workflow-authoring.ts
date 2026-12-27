import { z } from "zod";
import {
  workflowPrimitiveDeclarationsSchema,
  workflowScriptReferenceSchema,
  workflowScriptCredentialSchema,
} from "../workflow-primitives";
import type {
  ActivateStandaloneWorkflowRequest,
  CreateStandaloneWorkflowRequest,
  MutateStandaloneWorkflowDraftRequest,
  RollbackStandaloneWorkflowRequest,
  UndoStandaloneWorkflowDraftRequest,
  WorkflowDraftMutation,
  WorkflowAuthoredExecutableDocument,
  WorkflowExecutableDocument,
  WorkflowLayout,
} from "../workflow-authoring";
import {
  validateWorkflowBranchJoinContract,
  type WorkflowExecutableDocumentV4,
} from "../workflow-branch-join-contract";

const boundedId = z.string().trim().min(1).max(200);
const jsonSchema = z.record(z.string(), z.unknown());
const revision = z.number().int().nonnegative();

const port = z
  .object({
    id: boundedId,
    title: z.string().trim().max(300).optional(),
    schema: jsonSchema,
    required: z.boolean().optional(),
  })
  .strict();
const condition = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("input_equals"), inputId: boundedId, value: z.unknown() }).strict(),
  z
    .object({
      kind: z.literal("step_output_equals"),
      stepId: boundedId,
      outputId: boundedId,
      value: z.unknown(),
    })
    .strict(),
]);
const commonStep = {
  id: boundedId,
  title: z.string().trim().min(1).max(500),
  dependsOn: z.array(boundedId).max(500),
  dependencyJoin: z.literal("all"),
  inputPorts: z.array(port).max(200),
  outputPorts: z.array(port).max(200),
  condition: condition.optional(),
};
const capability = z
  .object({ capabilityId: boundedId, version: z.number().int().positive() })
  .strict();
const actionProfile = z.object({ id: boundedId, version: z.number().int().positive() }).strict();
const asset = z
  .object({ id: boundedId, version: z.string().trim().min(1).max(200).optional() })
  .strict();
const legacyStep = z.discriminatedUnion("kind", [
  z
    .object({
      ...commonStep,
      kind: z.literal("action"),
      capability,
      profile: actionProfile.optional(),
    })
    .strict(),
  z
    .object({
      ...commonStep,
      kind: z.literal("agent"),
      objective: z.string().trim().min(1).max(20_000),
      execution: z
        .object({
          profileId: boundedId,
          profile: z
            .object({ id: boundedId, version: z.number().int().positive() })
            .strict()
            .optional(),
          context: z.discriminatedUnion("kind", [
            z.object({ kind: z.literal("run_default") }).strict(),
            z
              .object({
                kind: z.literal("filesystem_context"),
                contextId: boundedId,
                revisionId: boundedId.optional(),
              })
              .strict(),
          ]),
          capabilityReferences: z.array(capability).max(100),
          skillReferences: z.array(asset).max(100),
          mcpReferences: z.array(asset).max(100),
          authority: z
            .object({
              mode: z.enum(["read_only", "workspace_write", "external_write"]),
              allowedPaths: z.array(z.string().trim().min(1).max(4_096)).max(100).optional(),
              allowedIntegrationIds: z.array(boundedId).max(100).optional(),
            })
            .strict(),
          limits: z
            .object({
              timeoutMs: z.number().int().positive().optional(),
              maxInputTokens: z.number().int().positive().optional(),
              maxOutputTokens: z.number().int().positive().optional(),
              maxCostUsd: z.number().positive().optional(),
            })
            .strict(),
          resultContract: z
            .object({
              acceptance: z.enum(["capture_only", "accept_valid_report"]),
              outputSchema: jsonSchema.optional(),
            })
            .strict(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ...commonStep,
      kind: z.literal("decision"),
      question: z.string().trim().min(1).max(10_000),
      inputSchema: jsonSchema,
      outcomes: z
        .array(
          z
            .object({
              id: boundedId,
              label: z.string().trim().min(1).max(500),
              response: z.enum(["approve", "deny", "cancel"]),
              runOutcome: z.enum(["continue", "fail", "cancel"]),
              value: z.unknown().optional(),
            })
            .strict(),
        )
        .min(1)
        .max(50),
    })
    .strict(),
]);
const workflowVersionReference = z
  .object({
    workflowId: boundedId,
    version: z.number().int().positive(),
    digest: z.string().trim().min(1).max(200),
  })
  .strict();
const childInputBinding = z.object({ stepInputId: boundedId, workflowInputId: boundedId }).strict();
const childOutputBinding = z
  .object({ workflowOutputId: boundedId, stepOutputId: boundedId })
  .strict();
const invokeStep = z
  .object({
    ...commonStep,
    kind: z.literal("invoke"),
    target: workflowVersionReference,
    execution: z.object({ kind: z.literal("inherit_root") }).strict(),
    inputBindings: z.array(childInputBinding).max(200),
    outputBindings: z.array(childOutputBinding).max(200),
  })
  .strict();
const repeatStep = z
  .object({
    ...commonStep,
    kind: z.literal("repeat"),
    target: workflowVersionReference,
    execution: z.object({ kind: z.literal("inherit_root") }).strict(),
    inputBindings: z
      .array(
        z
          .object({
            workflowInputId: boundedId,
            initial: z.object({ kind: z.literal("step_input"), inputId: boundedId }).strict(),
            subsequent: z.discriminatedUnion("kind", [
              z.object({ kind: z.literal("step_input"), inputId: boundedId }).strict(),
              z.object({ kind: z.literal("previous_child_output"), outputId: boundedId }).strict(),
            ]),
          })
          .strict(),
      )
      .max(200),
    outputBindings: z.array(childOutputBinding).max(200),
    until: z
      .object({
        kind: z.literal("child_output_equals"),
        outputId: boundedId,
        value: z.union([z.string(), z.number().finite(), z.boolean(), z.null()]),
      })
      .strict(),
    maxIterations: z.number().int().positive(),
    timeoutMs: z.number().int().positive(),
    onExhausted: z.enum(["fail", "needs_attention"]),
    onTimeout: z.enum(["fail", "needs_attention"]),
  })
  .strict();
const externalEventPredicate = z.discriminatedUnion("operator", [
  z.object({ fieldId: boundedId, operator: z.literal("equals"), value: z.unknown() }).strict(),
  z
    .object({
      fieldId: boundedId,
      operator: z.literal("in"),
      values: z.array(z.unknown()).min(1).max(100),
    })
    .strict(),
]);
const externalWaitStep = z
  .object({
    ...commonStep,
    kind: z.literal("external_wait"),
    eventContract: capability,
    integrationId: boundedId,
    predicates: z.array(externalEventPredicate).max(100),
    correlation: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("fact"), factIdInputId: boundedId }).strict(),
      z.object({ kind: z.literal("subject"), subjectInputId: boundedId }).strict(),
    ]),
    causality: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("run_started") }).strict(),
      z.object({ kind: z.literal("dependency_completed"), stepId: boundedId }).strict(),
    ]),
    applicability: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("immutable_context") }).strict(),
      z
        .object({
          kind: z.literal("context_revision"),
          contextIdInputId: boundedId,
          eventContextInputId: boundedId,
          eventContextFieldId: boundedId,
          expectedRevisionInputId: boundedId,
          eventRevisionFieldId: boundedId,
          revisionNamespace: boundedId,
        })
        .strict(),
    ]),
    outputBindings: z
      .array(z.object({ fieldId: boundedId, stepOutputId: boundedId }).strict())
      .max(200),
    timeoutMs: z.number().int().positive(),
    onTimeout: z.enum(["fail", "needs_attention"]),
  })
  .strict();
const v3Step = z.discriminatedUnion("kind", [
  ...legacyStep.options,
  invokeStep,
  repeatStep,
  externalWaitStep,
]);
const availabilityGuard = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("always") }).strict(),
  z
    .object({
      kind: z.literal("branch_outcome_selected"),
      stepId: boundedId,
      outcomeId: boundedId,
    })
    .strict(),
  z
    .object({
      kind: z.literal("join_predecessor_selected"),
      stepId: boundedId,
      predecessorStepId: boundedId,
    })
    .strict(),
]);
const dependencyEdgeV4 = z
  .object({
    stepId: boundedId,
    availability: availabilityGuard,
  })
  .strict();
const terminalPolicy = z.enum(["skip", "fail", "needs_attention"]);
const dependencyJoinV4 = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("all") }).strict(),
  z.object({ kind: z.literal("any"), onExhausted: terminalPolicy }).strict(),
  z
    .object({
      kind: z.literal("selected"),
      selector: z
        .object({
          kind: z.enum(["branch_outcome", "decision_outcome"]),
          stepId: boundedId,
        })
        .strict(),
      routes: z
        .array(
          z
            .object({
              outcomeId: boundedId,
              predecessorStepIds: z.array(boundedId).max(500),
            })
            .strict(),
        )
        .max(500),
      onSelectedNonSuccess: terminalPolicy,
    })
    .strict(),
]);
const commonStepV4 = {
  id: boundedId,
  title: z.string().trim().min(1).max(500),
  dependsOn: z.array(dependencyEdgeV4).max(500),
  dependencyJoin: dependencyJoinV4,
  inputPorts: z.array(port).max(200),
  outputPorts: z.array(port).max(200),
};
const v4Step = z.discriminatedUnion("kind", [
  z
    .object({
      ...commonStepV4,
      kind: z.literal("action"),
      capability,
      profile: actionProfile.optional(),
    })
    .strict(),
  z
    .object({
      ...commonStepV4,
      kind: z.literal("agent"),
      objective: legacyStep.options[1].shape.objective,
      execution: legacyStep.options[1].shape.execution,
    })
    .strict(),
  z
    .object({
      ...commonStepV4,
      kind: z.literal("decision"),
      question: legacyStep.options[2].shape.question,
      inputSchema: legacyStep.options[2].shape.inputSchema,
      outcomes: legacyStep.options[2].shape.outcomes,
    })
    .strict(),
  z
    .object({
      ...commonStepV4,
      kind: z.literal("invoke"),
      target: invokeStep.shape.target,
      execution: invokeStep.shape.execution,
      inputBindings: invokeStep.shape.inputBindings,
      outputBindings: invokeStep.shape.outputBindings,
    })
    .strict(),
  z
    .object({
      ...commonStepV4,
      kind: z.literal("repeat"),
      target: repeatStep.shape.target,
      execution: repeatStep.shape.execution,
      inputBindings: repeatStep.shape.inputBindings,
      outputBindings: repeatStep.shape.outputBindings,
      until: repeatStep.shape.until,
      maxIterations: repeatStep.shape.maxIterations,
      timeoutMs: repeatStep.shape.timeoutMs,
      onExhausted: repeatStep.shape.onExhausted,
      onTimeout: repeatStep.shape.onTimeout,
    })
    .strict(),
  z
    .object({
      ...commonStepV4,
      kind: z.literal("external_wait"),
      eventContract: externalWaitStep.shape.eventContract,
      integrationId: externalWaitStep.shape.integrationId,
      predicates: externalWaitStep.shape.predicates,
      correlation: externalWaitStep.shape.correlation,
      causality: externalWaitStep.shape.causality,
      applicability: externalWaitStep.shape.applicability,
      outputBindings: externalWaitStep.shape.outputBindings,
      timeoutMs: externalWaitStep.shape.timeoutMs,
      onTimeout: externalWaitStep.shape.onTimeout,
    })
    .strict(),
  z
    .object({
      ...commonStepV4,
      kind: z.literal("branch"),
      // Empty tuples export draft-7 `items: []`, which Codex's MCP schema
      // parser rejects. A zero-length typed array preserves the same values.
      inputPorts: z.array(port).length(0),
      outputPorts: z.array(port).length(0),
      source: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("workflow_input"), inputId: boundedId }).strict(),
        z
          .object({ kind: z.literal("step_output"), stepId: boundedId, outputId: boundedId })
          .strict(),
      ]),
      outcomes: z
        .array(
          z
            .object({
              id: boundedId,
              label: z.string().trim().min(1).max(500),
              match: z.discriminatedUnion("kind", [
                z
                  .object({
                    kind: z.literal("equals"),
                    value: z.union([z.string(), z.number().finite(), z.boolean(), z.null()]),
                  })
                  .strict(),
                z.object({ kind: z.literal("default") }).strict(),
              ]),
            })
            .strict(),
        )
        .min(1)
        .max(500),
    })
    .strict(),
]);
const bindingSource = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("workflow_input"), inputId: boundedId }).strict(),
  z.object({ kind: z.literal("step_output"), stepId: boundedId, outputId: boundedId }).strict(),
]);
const bindingTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("step_input"), stepId: boundedId, inputId: boundedId }).strict(),
  z.object({ kind: z.literal("workflow_output"), outputId: boundedId }).strict(),
]);
const binding = z.object({ id: boundedId, source: bindingSource, target: bindingTarget }).strict();
const bindingV4 = z.union([
  z
    .object({
      id: boundedId,
      source: z.object({ kind: z.literal("workflow_input"), inputId: boundedId }).strict(),
      target: bindingTarget,
    })
    .strict(),
  z
    .object({
      id: boundedId,
      source: z
        .object({ kind: z.literal("step_output"), stepId: boundedId, outputId: boundedId })
        .strict(),
      availability: availabilityGuard,
      target: bindingTarget,
    })
    .strict(),
]);
const policies = z
  .object({
    failureMode: z.enum(["fail_fast", "continue_independent"]),
    maxRunDurationMs: z.number().int().positive().optional(),
    defaultRetry: z
      .object({
        maxAttempts: z.number().int().positive(),
        backoffMs: z.number().int().nonnegative(),
      })
      .strict()
      .optional(),
  })
  .strict();

const manualTrigger = z.object({ id: boundedId, kind: z.literal("manual") }).strict();
const externalEventTrigger = z
  .object({
    id: boundedId,
    kind: z.literal("external_event"),
    eventContract: capability,
    integrationId: boundedId,
    predicates: z.array(externalEventPredicate).max(100),
    inputBindings: z.array(z.object({ fieldId: boundedId, inputId: boundedId }).strict()).max(200),
    runtimePolicy: z
      .object({
        profile: z.object({ id: boundedId, version: z.number().int().positive() }).strict(),
        context: z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("fixed"), contextId: boundedId }).strict(),
          z.object({ kind: z.literal("subject_repository") }).strict(),
        ]),
      })
      .strict(),
    correlation: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("event") }).strict(),
      z.object({ kind: z.literal("subject") }).strict(),
    ]),
    lateDelivery: z
      .object({
        maxAgeMs: z
          .number()
          .int()
          .positive()
          .max(365 * 24 * 60 * 60 * 1_000),
      })
      .strict(),
  })
  .strict();
const trigger = z.discriminatedUnion("kind", [manualTrigger, externalEventTrigger]);

const workflowExecutableCommon = {
  title: z.string().trim().min(1).max(500),
  description: z.string().trim().max(4_000).optional(),
  inputs: z.array(port).max(200),
  outputs: z.array(port).max(200),
  policies,
};

const workflowExecutableDocumentV1Schema = z
  .object({
    documentSchemaVersion: z.literal(1),
    ...workflowExecutableCommon,
    triggers: z.array(manualTrigger).length(1),
    steps: z.array(legacyStep).max(500),
    dataBindings: z.array(binding).max(1_000),
  })
  .strict();
const workflowExecutableDocumentV2Schema = z
  .object({
    documentSchemaVersion: z.literal(2),
    ...workflowExecutableCommon,
    triggers: z.array(trigger).min(1).max(20),
    steps: z.array(legacyStep).max(500),
    dataBindings: z.array(binding).max(1_000),
  })
  .strict();
const workflowExecutableDocumentV3Schema = z
  .object({
    documentSchemaVersion: z.literal(3),
    ...workflowExecutableCommon,
    triggers: z.array(trigger).min(1).max(20),
    steps: z.array(v3Step).max(500),
    dataBindings: z.array(binding).max(1_000),
  })
  .strict();
const workflowExecutableDocumentV4Schema = z
  .object({
    documentSchemaVersion: z.literal(4),
    ...workflowExecutableCommon,
    triggers: z.array(trigger).min(1).max(20),
    steps: z.array(v4Step).max(500),
    dataBindings: z.array(bindingV4).max(1_000),
  })
  .strict();

import { workflowScriptCheckSchema } from "../workflow-script-check";
const handlerAuthority = z
  .object({
    mode: z.enum(["read_only", "workspace_write", "external_write"]),
    allowedPaths: z.array(z.string().min(1)).max(100).optional(),
    allowedIntegrationIds: z.array(boundedId).max(100).optional(),
  })
  .strict();
const handlerEnvironment = z
  .object({ id: boundedId, version: z.number().int().positive() })
  .strict();
const handlerAgentProfile = z
  .object({ id: boundedId, version: z.number().int().positive().optional() })
  .strict();
const handlerStepBinding = z
  .object({
    authority: handlerAuthority,
    agentProfile: handlerAgentProfile.optional(),
    environment: handlerEnvironment.optional(),
    credentials: z.array(workflowScriptCredentialSchema).max(32).optional(),
  })
  .strict();
const workflowHandlerSourceReferenceSchema = z.union([
  workflowVersionReference,
  z.object({ kind: z.literal("local"), id: boundedId }).strict(),
  z
    .object({
      kind: z.literal("library"),
      id: boundedId,
      version: z.number().int().positive(),
      digest: z.string().min(1).max(200),
      bindings: z.record(boundedId, handlerStepBinding).optional(),
    })
    .strict(),
]);
const workflowExecutableDocumentV5BaseSchema = workflowExecutableDocumentV4Schema
  .extend({
    documentSchemaVersion: z.literal(5),
    primitives: workflowPrimitiveDeclarationsSchema,
    scriptChecks: z.array(workflowScriptCheckSchema).max(500).optional(),
    steps: z
      .array(
        z.discriminatedUnion("kind", [
          ...v4Step.options,
          z
            .object({
              ...commonStepV4,
              kind: z.literal("script"),
              script: z.discriminatedUnion("kind", [
                z
                  .object({ kind: z.literal("asset"), reference: workflowScriptReferenceSchema })
                  .strict(),
                z.object({ kind: z.literal("input"), inputId: boundedId }).strict(),
              ]),
              environment: z
                .object({ id: boundedId, version: z.number().int().positive() })
                .strict(),
              credentials: z.array(workflowScriptCredentialSchema).max(32).optional(),
              generatedCheck: workflowScriptCheckSchema.omit({ script: true }).optional(),
              authority: z
                .object({
                  mode: z.enum(["read_only", "workspace_write", "external_write"]),
                  allowedPaths: z.array(z.string().min(1)).max(100).optional(),
                  allowedIntegrationIds: z.array(boundedId).max(100).optional(),
                })
                .strict(),
            })
            .strict(),
          z
            .object({
              ...commonStepV4,
              kind: z.literal("event_loop"),
              handlers: z
                .array(
                  z
                    .object({
                      eventType: boundedId,
                      target: workflowHandlerSourceReferenceSchema,
                      eventsInputId: boundedId,
                    })
                    .strict(),
                )
                .min(1)
                .max(100),
              batchSize: z.number().int().min(1).max(1000),
              handlerBudget: z
                .object({
                  timeoutMs: z.number().int().min(1000).max(86_400_000),
                  maxChildRuns: z.number().int().min(1).max(1000),
                })
                .strict(),
              completion: z.discriminatedUnion("kind", [
                z.object({ kind: z.literal("approval") }).strict(),
                z
                  .object({
                    kind: z.literal("handler_output"),
                    outputId: boundedId,
                    value: z.union([z.string(), z.number().finite(), z.boolean(), z.null()]),
                  })
                  .strict(),
              ]),
            })
            .strict(),
        ]),
      )
      .max(500),
  })
  .strict();

export const workflowLocalHandlerDefinitionSchema = z
  .object({
    id: boundedId,
    title: z.string().trim().min(1).max(500),
    document: workflowExecutableDocumentV5BaseSchema,
    layout: z.lazy(() => workflowLayoutSchema).optional(),
    requirements: z
      .array(
        z
          .object({
            stepId: boundedId,
            authority: z.enum(["read_only", "workspace_write", "external_write"]),
            agentProfile: handlerAgentProfile.optional(),
            runtime: handlerEnvironment.optional(),
            connections: z
              .array(workflowScriptCredentialSchema.omit({ bindingId: true }))
              .max(32)
              .optional(),
          })
          .strict(),
      )
      .max(500)
      .optional(),
  })
  .strict();
export const workflowExecutableDocumentV5Schema = workflowExecutableDocumentV5BaseSchema
  .extend({
    localHandlers: z.array(workflowLocalHandlerDefinitionSchema).max(100).optional(),
  })
  .strict();

export const workflowExecutableDocumentSchema: z.ZodType<WorkflowExecutableDocument> = z
  .discriminatedUnion("documentSchemaVersion", [
    workflowExecutableDocumentV1Schema,
    workflowExecutableDocumentV2Schema,
    workflowExecutableDocumentV3Schema,
  ])
  .superRefine((value, context) => {
    if (
      value.documentSchemaVersion !== 1 &&
      value.triggers.filter((item) => item.kind === "manual").length > 1
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["triggers"],
        message: `Schema-v${value.documentSchemaVersion} workflows may declare at most one manual trigger.`,
      });
    }
  }) as z.ZodType<WorkflowExecutableDocument>;

export const workflowAuthoredExecutableDocumentSchema: z.ZodType<WorkflowAuthoredExecutableDocument> =
  z
    .discriminatedUnion("documentSchemaVersion", [
      workflowExecutableDocumentV1Schema,
      workflowExecutableDocumentV2Schema,
      workflowExecutableDocumentV3Schema,
      workflowExecutableDocumentV4Schema,
      workflowExecutableDocumentV5Schema,
    ])
    .superRefine((value, context) => {
      if (
        value.documentSchemaVersion !== 1 &&
        value.triggers.filter((item) => item.kind === "manual").length > 1
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["triggers"],
          message: `Schema-v${value.documentSchemaVersion} workflows may declare at most one manual trigger.`,
        });
      }
      if (value.documentSchemaVersion === 4) {
        for (const issue of validateWorkflowBranchJoinContract(
          value as WorkflowExecutableDocumentV4,
        )) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: issue.path
              .split(".")
              .map((segment) => (/^\d+$/.test(segment) ? Number(segment) : segment)),
            message: `[${issue.code}] ${issue.message}`,
          });
        }
      }
    }) as z.ZodType<WorkflowAuthoredExecutableDocument>;

export const workflowLayoutSchema: z.ZodType<WorkflowLayout> = z
  .object({
    steps: z
      .array(
        z
          .object({
            stepId: boundedId,
            x: z.number().finite(),
            y: z.number().finite(),
            collapsed: z.boolean().optional(),
          })
          .strict(),
      )
      .max(500),
    groups: z
      .array(
        z
          .object({
            id: boundedId,
            title: z.string().trim().min(1).max(500),
            stepIds: z.array(boundedId).max(500),
            collapsed: z.boolean().optional(),
          })
          .strict(),
      )
      .max(200),
  })
  .strict();

export const workflowDraftMutationSchema: z.ZodType<WorkflowDraftMutation> = z.discriminatedUnion(
  "type",
  [
    z
      .object({
        type: z.literal("replace_script_checks"),
        checks: z.array(workflowScriptCheckSchema).max(500),
      })
      .strict(),
    z
      .object({
        type: z.literal("upgrade_document_schema"),
        targetVersion: z.union([z.literal(3), z.literal(4), z.literal(5)]),
      })
      .strict(),
    z.object({ type: z.literal("add_step"), step: v3Step }).strict(),
    z.object({ type: z.literal("add_step_v4"), step: v4Step }).strict(),
    z
      .object({
        type: z.literal("add_step_v5"),
        step: workflowExecutableDocumentV5Schema.shape.steps.element,
      })
      .strict(),
    z
      .object({
        type: z.literal("upsert_local_handler"),
        handler: workflowLocalHandlerDefinitionSchema,
      })
      .strict(),
    z.object({ type: z.literal("remove_local_handler"), handlerId: boundedId }).strict(),
    z
      .object({
        type: z.literal("replace_step_v5"),
        stepId: boundedId,
        step: workflowExecutableDocumentV5Schema.shape.steps.element,
      })
      .strict(),
    z
      .object({
        type: z.literal("replace_primitives"),
        primitives: workflowPrimitiveDeclarationsSchema,
      })
      .strict(),
    z.object({ type: z.literal("remove_step"), stepId: boundedId }).strict(),
    z.object({ type: z.literal("replace_step"), stepId: boundedId, step: v3Step }).strict(),
    z.object({ type: z.literal("replace_step_v4"), stepId: boundedId, step: v4Step }).strict(),
    z
      .object({
        type: z.literal("connect_dependency"),
        stepId: boundedId,
        dependsOnStepId: boundedId,
      })
      .strict(),
    z
      .object({
        type: z.literal("connect_dependency_v4"),
        stepId: boundedId,
        dependency: dependencyEdgeV4,
      })
      .strict(),
    z
      .object({
        type: z.literal("disconnect_dependency"),
        stepId: boundedId,
        dependsOnStepId: boundedId,
      })
      .strict(),
    z
      .object({
        type: z.literal("set_dependency_join_v4"),
        stepId: boundedId,
        join: dependencyJoinV4,
      })
      .strict(),
    z.object({ type: z.literal("connect_binding"), binding }).strict(),
    z.object({ type: z.literal("connect_binding_v4"), binding: bindingV4 }).strict(),
    z.object({ type: z.literal("disconnect_binding"), bindingId: boundedId }).strict(),
    z
      .object({ type: z.literal("replace_triggers"), triggers: z.array(trigger).min(1).max(20) })
      .strict(),
    z.object({ type: z.literal("replace_policies"), policies }).strict(),
    z
      .object({
        type: z.literal("move_step"),
        stepId: boundedId,
        x: z.number().finite(),
        y: z.number().finite(),
      })
      .strict(),
    z
      .object({ type: z.literal("set_step_collapsed"), stepId: boundedId, collapsed: z.boolean() })
      .strict(),
    z
      .object({
        type: z.literal("upsert_layout_group"),
        group: z
          .object({
            id: boundedId,
            title: z.string().trim().min(1).max(500),
            stepIds: z.array(boundedId).max(500),
            collapsed: z.boolean().optional(),
          })
          .strict(),
      })
      .strict(),
    z.object({ type: z.literal("remove_layout_group"), groupId: boundedId }).strict(),
  ],
) as z.ZodType<WorkflowDraftMutation>;

export const createStandaloneWorkflowRequestSchema: z.ZodType<CreateStandaloneWorkflowRequest> = z
  .object({
    workflowId: boundedId,
    executable: workflowAuthoredExecutableDocumentSchema,
    layout: workflowLayoutSchema.optional(),
  })
  .strict();

export const mutateStandaloneWorkflowDraftRequestSchema: z.ZodType<MutateStandaloneWorkflowDraftRequest> =
  z
    .object({
      expectedRevision: revision,
      expectedLayoutRevision: revision,
      clientMutationId: boundedId,
      mutations: z.array(workflowDraftMutationSchema).min(1).max(100),
    })
    .strict();

export const undoStandaloneWorkflowDraftRequestSchema: z.ZodType<UndoStandaloneWorkflowDraftRequest> =
  z
    .object({
      expectedRevision: revision,
      expectedLayoutRevision: revision,
      clientMutationId: boundedId,
    })
    .strict();

export const activateStandaloneWorkflowRequestSchema: z.ZodType<ActivateStandaloneWorkflowRequest> =
  z
    .object({
      expectedRevision: revision,
      expectedLayoutRevision: revision,
    })
    .strict();

export const rollbackStandaloneWorkflowRequestSchema: z.ZodType<RollbackStandaloneWorkflowRequest> =
  z
    .object({
      version: z.number().int().positive(),
    })
    .strict();
