import {
  WORKFLOW_PRIMITIVES_PUBLIC_ACTIVATION_SUPPORTED,
  validateWorkflowJsonValue,
  workflowPrimitiveDeploymentRequestSchema,
  workflowPrimitiveDeploymentStatusRequestSchema,
  type WorkflowActor,
  type WorkflowPrimitiveDeploymentRequest,
  type WorkflowPrimitiveDeploymentStatusRequest,
  type WorkflowValidationIssue,
  type WorkflowVersion,
} from "@agent-canvas/shared";
import type { WorkflowStore } from "./store";
import type { WorkflowScriptRuntime } from "./script-runtime";
import type { createWorkflowPrimitivesCoordinator } from "./primitives-coordinator";
import { WorkflowPrimitiveError } from "./primitives-store";
import { portsSchema } from "./scheduler";

/** Human deployment boundary. Proposal/attempt tools never receive this capability. */
export function createWorkflowPrimitiveDeploymentActions(input: {
  definitions: Pick<WorkflowStore, "getWorkflow" | "getWorkflowVersion">;
  coordinator: ReturnType<typeof createWorkflowPrimitivesCoordinator>;
  scripts: WorkflowScriptRuntime;
  assertWritable: (operation: string) => void;
  preflight: (version: WorkflowVersion) => readonly WorkflowValidationIssue[];
  /** Trusted acceptance composition only; never sourced from a request or environment variable. */
  activationSupported?: boolean;
}) {
  const assertActivation = (actor: WorkflowActor) => {
    if (actor.kind !== "human" || !actor.id.trim())
      throw new WorkflowPrimitiveError(
        "invalid",
        "Deployment requires the human activation boundary.",
      );
    if (!(input.activationSupported ?? WORKFLOW_PRIMITIVES_PUBLIC_ACTIVATION_SUPPORTED))
      throw new WorkflowPrimitiveError(
        "paused",
        "Schema-v5 deployment is gated until real-provider release acceptance passes.",
      );
  };
  const exactVersion = (workflowId: string, version: number, digest: string) => {
    const resolved = input.definitions.getWorkflowVersion(workflowId, version);
    if (!resolved)
      throw new WorkflowPrimitiveError(
        "unknown",
        "Activate this immutable workflow version before deploying it.",
      );
    if (resolved.executable.documentSchemaVersion !== 5 || resolved.digest !== digest)
      throw new WorkflowPrimitiveError(
        "conflict",
        "The selected version does not match the expected schema-v5 digest.",
      );
    return resolved;
  };
  const preflight = async (root: WorkflowVersion, inputs: Record<string, unknown>) => {
    const issues = validateWorkflowJsonValue(portsSchema(root.executable.inputs), inputs, "inputs");
    if (issues.length)
      throw new WorkflowPrimitiveError("invalid", issues.map((issue) => issue.message).join(" "));
    const visited = new Set<string>();
    const visit = async (version: WorkflowVersion) => {
      const key = `${version.workflowId}@${version.version}`;
      if (visited.has(key)) return;
      visited.add(key);
      const issues = input.preflight(version).filter((issue) => issue.severity === "error");
      if (issues.length)
        throw new WorkflowPrimitiveError("invalid", issues.map((issue) => issue.message).join(" "));
      const scripts = [
        ...version.executable.steps.filter((step) => step.kind === "script"),
        ...(version.executable.documentSchemaVersion === 5
          ? version.executable.primitives.schedules.flatMap((schedule) =>
              schedule.action.kind === "script"
                ? [
                    {
                      ...schedule.action,
                      script: { kind: "asset" as const, reference: schedule.action.script },
                    },
                  ]
                : [],
            )
          : []),
      ];
      for (const script of scripts) {
        if (script.script.kind === "asset") await input.scripts.readScript(script.script.reference);
        const environment = await input.scripts.inspectEnvironment(script.environment);
        if (environment.status !== "ready")
          throw new WorkflowPrimitiveError(
            "paused",
            `Prepare environment ${script.environment.id}@${script.environment.version} before deployment. ${"diagnostic" in environment ? environment.diagnostic : environment.status}`,
          );
      }
      for (const step of version.executable.steps) {
        const targets =
          step.kind === "event_loop"
            ? step.handlers.map((handler) => handler.target)
            : step.kind === "invoke" || step.kind === "repeat"
              ? [step.target]
              : [];
        for (const target of targets) {
          if (!("workflowId" in target))
            throw new WorkflowPrimitiveError(
              "invalid",
              "Activate the workflow to compile its handler references before deployment.",
            );
          const child = input.definitions.getWorkflowVersion(target.workflowId, target.version);
          if (!child || child.digest !== target.digest)
            throw new WorkflowPrimitiveError(
              "conflict",
              `Pinned handler ${target.workflowId}@${target.version} is unavailable or changed.`,
            );
          await visit(child);
        }
      }
    };
    await visit(root);
  };
  return {
    list: input.coordinator.listDeployments,
    preflight,
    async deploy(
      workflowId: string,
      raw: WorkflowPrimitiveDeploymentRequest,
      actor: WorkflowActor,
    ) {
      input.assertWritable("Deploy workflow primitives");
      assertActivation(actor);
      const request = workflowPrimitiveDeploymentRequestSchema.parse(raw);
      const version = exactVersion(workflowId, request.version, request.expectedDigest);
      if (!version.executable.steps.some((step) => step.kind === "event_loop"))
        throw new WorkflowPrimitiveError(
          "invalid",
          "A persistent deployment requires a root event_loop.",
        );
      await preflight(version, request.inputs);
      // Recheck after asynchronous runtime inspection; a stale editor must not deploy a superseded selection.
      if (input.definitions.getWorkflow(workflowId)?.activeVersion !== version.version)
        throw new WorkflowPrimitiveError(
          "conflict",
          "The active workflow version changed. Reload before deploying.",
        );
      return input.coordinator.install(
        {
          snapshot: {
            workflowId,
            version: version.version,
            digest: version.digest,
            sourceDraftRevision: version.sourceDraftRevision,
            executable: version.executable,
            executableSnapshot: version.executableSnapshot,
          },
          execution: request.execution,
          inputs: request.inputs,
        },
        actor,
        request.reason,
      );
    },
    async setEnabled(
      workflowId: string,
      raw: WorkflowPrimitiveDeploymentStatusRequest,
      actor: WorkflowActor,
    ) {
      input.assertWritable("Change workflow deployment status");
      const request = workflowPrimitiveDeploymentStatusRequestSchema.parse(raw);
      if (request.enabled) {
        assertActivation(actor);
        const version = exactVersion(workflowId, request.version, request.expectedDigest);
        const prior = input.coordinator
          .listDeployments(workflowId)
          .find((deployment) => deployment.version === request.version);
        if (!prior) throw new WorkflowPrimitiveError("unknown", "Deployment is unavailable.");
        await preflight(version, prior.inputs);
      }
      return input.coordinator.setDeploymentEnabled(workflowId, request, actor);
    },
  };
}
export type WorkflowPrimitiveDeploymentActions = ReturnType<
  typeof createWorkflowPrimitiveDeploymentActions
>;
