import {
  validateWorkflowDraft,
  workflowCanonicalDigest,
  workflowExecutableDigest,
  type WorkflowAuthoredExecutableDocument,
  type WorkflowValidationIssue,
  type WorkflowVersion,
} from "./workflow-authoring";
import { canonicalWorkflowJson } from "./workflow-domain";
import {
  validateWorkflowControlReferences,
  type WorkflowControlValidationCatalog,
} from "./workflow-control";
import type {
  WorkflowLocalHandlerDefinition,
  WorkflowHandlerStepBinding,
  WorkflowHandlerStepRequirement,
} from "./workflow-primitives-document";
import { z } from "zod";

export const publishWorkflowHandlerRequestSchema = z
  .object({
    handlerId: z.string().min(1).max(256),
    title: z.string().trim().min(1).max(500),
    libraryId: z.string().min(1).max(256).optional(),
    expectedLibraryVersion: z.number().int().nonnegative().default(0),
    expectedRevision: z.number().int().nonnegative(),
    expectedLayoutRevision: z.number().int().nonnegative(),
    idempotencyKey: z.string().min(1).max(256),
  })
  .strict();
export type PublishWorkflowHandlerRequest = z.infer<typeof publishWorkflowHandlerRequestSchema>;
export type PublishWorkflowHandlerResponse = {
  library: WorkflowHandlerLibraryVersion;
  draft: import("./workflow-authoring").WorkflowAuthoredDraft;
};
export const copyWorkflowHandlerRequestSchema = z
  .object({
    stepId: z.string().min(1).max(256),
    eventType: z.string().min(1).max(256),
    expectedRevision: z.number().int().nonnegative(),
    expectedLayoutRevision: z.number().int().nonnegative(),
    idempotencyKey: z.string().min(1).max(256),
  })
  .strict();
export type CopyWorkflowHandlerRequest = z.infer<typeof copyWorkflowHandlerRequestSchema>;

export type WorkflowHandlerLibraryVersion = {
  id: string;
  version: number;
  digest: string;
  title: string;
  definition: WorkflowLocalHandlerDefinition;
  publishedAt: string;
};
export type WorkflowCompiledHandler = {
  key: string;
  version: WorkflowVersion;
  library?: { id: string; version: number; digest: string };
};
export type WorkflowHandlerCompilation = {
  executable: WorkflowAuthoredExecutableDocument;
  handlers: WorkflowCompiledHandler[];
  issues: WorkflowValidationIssue[];
};

/** Pure compilation: no identities, versions, or writes are accepted from the authoring agent. */
export function compileWorkflowHandlers(input: {
  workflowId: string;
  executable: WorkflowAuthoredExecutableDocument;
  catalog: WorkflowControlValidationCatalog;
  library?: readonly WorkflowHandlerLibraryVersion[];
}): WorkflowHandlerCompilation {
  const executable = structuredClone(input.executable);
  const issues: WorkflowValidationIssue[] = [];
  const handlers = new Map<string, WorkflowCompiledHandler>();
  const add = (code: string, message: string, path: string) =>
    issues.push({ code, message, path, severity: "error" });
  if (executable.documentSchemaVersion !== 5) return { executable, handlers: [], issues };
  const definitions = new Map<string, WorkflowLocalHandlerDefinition>();
  for (const [index, definition] of (executable.localHandlers ?? []).entries()) {
    const path = `executable.localHandlers.${index}`;
    if (definitions.has(definition.id))
      add("local_handler_duplicate", "Local handler names must be unique.", path);
    definitions.set(definition.id, definition);
    issues.push(...validateWorkflowHandlerDefinition(definition, path));
  }
  delete executable.localHandlers;
  delete executable.scriptChecks;
  for (const [stepIndex, step] of executable.steps.entries()) {
    if (step.kind !== "event_loop") continue;
    step.handlers = step.handlers.map((handler, handlerIndex) => {
      if (!("kind" in handler.target)) return handler;
      const target = handler.target;
      const path = `executable.steps.${stepIndex}.handlers.${handlerIndex}.target`;
      const library =
        target.kind === "library"
          ? input.library?.find(
              (item) =>
                item.id === target.id &&
                item.version === target.version &&
                item.digest === target.digest,
            )
          : undefined;
      const definition = target.kind === "local" ? definitions.get(target.id) : library?.definition;
      if (!definition) {
        add(
          "handler_source_unresolved",
          `The ${target.kind} handler ${target.id} is unavailable. Select or create a handler through authoring discovery.`,
          path,
        );
        return handler;
      }
      if (library && workflowCanonicalDigest(library.definition) !== library.digest) {
        add(
          "handler_library_digest_invalid",
          "The library definition does not match its immutable digest.",
          path,
        );
        return handler;
      }
      if (library) issues.push(...validateWorkflowHandlerDefinition(definition, path));
      // Different consumer bindings or adopted versions must not share a compiled instance.
      const key = `${target.kind}:${target.id}${target.kind === "library" ? `:${workflowCanonicalDigest(target)}` : ""}`;
      let compiled = handlers.get(key);
      if (!compiled) {
        const workflowId = `handler-${workflowCanonicalDigest([input.workflowId, key]).split(":")[1]}`;
        const document = structuredClone(definition.document);
        delete document.localHandlers;
        delete document.scriptChecks;
        if (target.kind === "library") {
          for (const requirement of definition.requirements ?? []) {
            const binding = target.bindings?.[requirement.stepId];
            const step = document.steps.find((step) => step.id === requirement.stepId);
            if (!binding || !step || (step.kind !== "script" && step.kind !== "agent")) {
              add(
                "handler_binding_required",
                `Choose consumer access and runtime for ${definition.title} / ${requirement.stepId}.`,
                path,
              );
              continue;
            }
            if (binding.authority.mode !== requirement.authority)
              add(
                "handler_authority_incompatible",
                `Step ${requirement.stepId} requires an explicit ${requirement.authority} grant.`,
                path,
              );
            if (step.kind === "agent") {
              step.execution.authority = structuredClone(binding.authority);
              if (!binding.agentProfile)
                add(
                  "handler_agent_profile_required",
                  `Choose a consumer agent profile for ${requirement.stepId}.`,
                  path,
                );
              else {
                step.execution.profileId = binding.agentProfile.id;
                if (binding.agentProfile.version)
                  step.execution.profile = {
                    id: binding.agentProfile.id,
                    version: binding.agentProfile.version,
                  };
                else delete step.execution.profile;
              }
            } else {
              step.authority = structuredClone(binding.authority);
              if (!binding.environment)
                add(
                  "handler_environment_required",
                  `Choose a runtime for ${requirement.stepId}.`,
                  path,
                );
              else step.environment = structuredClone(binding.environment);
              step.credentials = structuredClone(binding.credentials ?? []);
              for (const connection of requirement.connections ?? []) {
                const credential = step.credentials.find(
                  (credential) =>
                    credential.environmentVariable === connection.environmentVariable &&
                    credential.integrationId === connection.integrationId &&
                    credential.field === connection.field,
                );
                if (!credential)
                  add(
                    "handler_connection_required",
                    `Connect ${connection.integrationId} for ${requirement.stepId} (${connection.environmentVariable}).`,
                    path,
                  );
              }
            }
          }
        }
        for (const state of document.primitives.state) {
          const owner = executable.primitives.state.find(
            (value) => value.scope === state.scope && value.namespace === state.namespace,
          );
          if (!owner || canonicalWorkflowJson(owner.schema) !== canonicalWorkflowJson(state.schema))
            add(
              "handler_state_incompatible",
              `Declare the compatible ${state.scope} state namespace ${state.namespace} on the consuming workflow.`,
              path,
            );
        }
        const digest = workflowExecutableDigest(document);
        const snapshot = canonicalWorkflowJson(document);
        const existing = input.catalog.versions.filter(
          (version) => version.workflowId === workflowId,
        );
        const matching = existing.find(
          (version) => version.digest === digest && version.executableSnapshot === snapshot,
        );
        const version = matching ?? {
          workflowId,
          version: Math.max(0, ...existing.map((item) => item.version)) + 1,
          digest,
          sourceDraftRevision: 0,
          executable: document,
          executableSnapshot: snapshot,
          activatedBy: { kind: "system" as const, id: input.workflowId },
          activatedAt: "1970-01-01T00:00:00.000Z",
        };
        compiled = {
          key,
          version,
          ...(library
            ? { library: { id: library.id, version: library.version, digest: library.digest } }
            : {}),
        };
        handlers.set(key, compiled);
      }
      return {
        ...handler,
        target: {
          workflowId: compiled.version.workflowId,
          version: compiled.version.version,
          digest: compiled.version.digest,
        },
      };
    });
  }
  const compiledVersions = [...handlers.values()].map((handler) => handler.version);
  const keys = new Set(
    compiledVersions.map((version) => `${version.workflowId}@${version.version}`),
  );
  issues.push(
    ...validateWorkflowControlReferences({
      workflowId: input.workflowId,
      executable,
      catalog: {
        ...input.catalog,
        versions: [
          ...input.catalog.versions.filter(
            (version) => !keys.has(`${version.workflowId}@${version.version}`),
          ),
          ...compiledVersions,
        ],
      },
    }),
  );
  return { executable, handlers: [...handlers.values()], issues };
}

export function validateWorkflowHandlerDefinition(
  definition: WorkflowLocalHandlerDefinition,
  path = "handler",
): WorkflowValidationIssue[] {
  const document = definition.document;
  const issues = validateWorkflowDraft(
    { executable: document, layout: definition.layout ?? { steps: [], groups: [] } },
    { controlRuntimeSupported: true, branchJoinRuntimeSupported: true },
  ).map((issue) => ({ ...issue, path: `${path}.document.${issue.path}` }));
  const add = (code: string, message: string) =>
    issues.push({ code, message, path, severity: "error" });
  if (document.localHandlers?.length || document.steps.some((step) => step.kind === "event_loop"))
    add(
      "nested_event_loop_unsupported",
      "Handlers cannot contain persistent event loops or local handler definitions.",
    );
  if (
    document.primitives.schedules.length ||
    document.primitives.webhooks?.length ||
    document.triggers.some((trigger) => trigger.kind !== "manual")
  )
    add(
      "handler_ingress_unsupported",
      "Handlers are invoked by their owner; schedules and external triggers belong to the root workflow.",
    );
  if (
    !document.inputs.some((port) => port.id === "workflowContext" && port.schema.type === "object")
  )
    add("event_handler_context_missing", "Declare the workflowContext object input.");
  if (
    !document.outputs.some((port) => port.id === "workflowResult" && port.schema.type === "object")
  )
    add("event_handler_result_missing", "Declare the workflowResult object output.");
  return issues;
}

/** Strip owner access from a reusable definition; preserve it only in the originating consumer. */
export function prepareWorkflowHandlerPublication(source: WorkflowLocalHandlerDefinition): {
  definition: WorkflowLocalHandlerDefinition;
  bindings: Record<string, WorkflowHandlerStepBinding>;
} {
  const definition = structuredClone(source);
  const bindings: Record<string, WorkflowHandlerStepBinding> = {};
  const requirements: WorkflowHandlerStepRequirement[] = [];
  for (const step of definition.document.steps) {
    if (step.kind === "external_wait")
      throw new Error(
        `Handler ${step.id} has an owner-specific external wait. Resolve its connection requirement before publication.`,
      );
    if (step.kind !== "script" && step.kind !== "agent") continue;
    const authority = step.kind === "script" ? step.authority : step.execution.authority;
    if (authority.allowedPaths?.length)
      throw new Error(
        `Handler ${step.id} contains owner filesystem paths. Use consumer inputs before publication.`,
      );
    if (
      step.kind === "agent" &&
      (step.execution.context.kind !== "run_default" ||
        step.execution.mcpReferences.length ||
        step.execution.skillReferences.length)
    )
      throw new Error(
        `Handler ${step.id} contains owner-specific context or tool references. Use the consuming run context before publication.`,
      );
    const agentProfile =
      step.kind === "agent"
        ? {
            id: step.execution.profileId,
            ...(step.execution.profile ? { version: step.execution.profile.version } : {}),
          }
        : undefined;
    bindings[step.id] = {
      authority: structuredClone(authority),
      ...(step.kind === "script"
        ? {
            environment: structuredClone(step.environment),
            credentials: structuredClone(step.credentials ?? []),
          }
        : { agentProfile }),
    };
    requirements.push({
      stepId: step.id,
      authority: authority.mode,
      ...(step.kind === "script"
        ? {
            runtime: structuredClone(step.environment),
            connections: (step.credentials ?? []).map(
              ({ bindingId: _bindingId, ...requirement }) => requirement,
            ),
          }
        : { agentProfile }),
    });
    if (step.kind === "agent") {
      step.execution.authority = { mode: "read_only" };
      step.execution.profileId = `consumer-agent:${step.id}`;
      delete step.execution.profile;
    } else {
      step.authority = { mode: "read_only" };
      step.environment = { id: `consumer-runtime:${step.id}`, version: 1 };
      delete step.credentials;
    }
  }
  definition.requirements = requirements;
  return { definition, bindings };
}
