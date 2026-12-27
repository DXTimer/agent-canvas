import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  canonicalWorkflowJson,
  validateWorkflowDraft,
  WORKFLOW_POLL_CHECK_SCENARIOS,
  type WorkflowAuthoredExecutableDocument,
  type WorkflowLayout,
  type WorkflowValidationIssue,
  type WorkflowScriptCheck,
  type WorkflowAuthoringReadiness,
  type WorkflowScriptCredential,
  type IntegrationAuthorizationBindingRecord,
  type WorkflowAuthoredDraft,
} from "@agent-canvas/shared";
import type { WorkflowStore } from "./store";
import { primitiveDigest, type WorkflowPrimitivesDatabase } from "./primitives-store";
import type { WorkflowScriptRuntime } from "./script-runtime";
import type { WorkflowCheckContract, WorkflowScriptChecks } from "./script-checks";

export function createWorkflowAuthoringValidation(input: {
  db: WorkflowPrimitivesDatabase;
  workflows: WorkflowStore;
  scripts: WorkflowScriptRuntime;
  checks: WorkflowScriptChecks;
  dataDir: string;
  hostId: string;
  blobPath: (digest: string) => string;
  bindings: () => IntegrationAuthorizationBindingRecord[];
  preflight: (draft: WorkflowAuthoredDraft) => readonly WorkflowValidationIssue[];
  preparation?: (
    scopeId: string,
    document: WorkflowAuthoredExecutableDocument,
  ) => import("@agent-canvas/shared").WorkflowPreparationCheck[];
}) {
  const validate = (
    scopeId: string,
    executable: WorkflowAuthoredExecutableDocument,
    layout: WorkflowLayout = { steps: [], groups: [] },
    handlerId?: string,
  ) => {
    const compilation = input.workflows.compileWorkflowDraft(scopeId, executable);
    const issues: WorkflowValidationIssue[] = [
      ...validateWorkflowDraft(
        { executable, layout },
        { controlRuntimeSupported: true, branchJoinRuntimeSupported: true },
      ),
      ...compilation.issues,
    ];
    const tasks: Array<{ check: WorkflowScriptCheck; contract: WorkflowCheckContract }> = [];
    const receipts: WorkflowAuthoringReadiness["checks"] = [];
    const environments = input.scripts.listEnvironments();
    const bindings = input.bindings();
    const add = (
      code: string,
      message: string,
      path: string,
      stage: WorkflowValidationIssue["stage"] = "setup",
    ) => issues.push({ code, message, path, severity: "error", stage });
    const sourceDocuments = [
      executable,
      ...(executable.documentSchemaVersion === 5
        ? (executable.localHandlers ?? []).map((handler) => handler.document)
        : []),
    ];
    const library = input.workflows.listHandlerLibraryVersions();
    for (const compiled of compilation.handlers)
      if (compiled.library) {
        const definition = library.find(
          (item) =>
            item.id === compiled.library!.id &&
            item.version === compiled.library!.version &&
            item.digest === compiled.library!.digest,
        );
        if (definition) sourceDocuments.push(definition.definition.document);
      }
    const documents = [
      { id: scopeId, executable: compilation.executable },
      ...compilation.handlers.map((handler) => ({
        id: handler.version.workflowId,
        executable: handler.version.executable,
      })),
    ];
    const visited = new Set(
      compilation.handlers.map(
        (handler) => `${handler.version.workflowId}@${handler.version.version}`,
      ),
    );
    const legacyDependencies = new Set<string>();
    for (const document of documents)
      for (const step of document.executable.steps) {
        const refs =
          step.kind === "invoke" || step.kind === "repeat"
            ? [step.target]
            : step.kind === "event_loop"
              ? step.handlers
                  .map((handler) => handler.target)
                  .filter((target) => "workflowId" in target)
              : [];
        for (const ref of refs) {
          if (!("workflowId" in ref) || visited.has(`${ref.workflowId}@${ref.version}`)) continue;
          visited.add(`${ref.workflowId}@${ref.version}`);
          const version = input.workflows.getWorkflowVersion(ref.workflowId, ref.version);
          if (version && version.digest === ref.digest) {
            const id = `${ref.workflowId}@${ref.version}`;
            documents.push({ id, executable: version.executable });
            const source = input.workflows.getWorkflowVersionSource(ref.workflowId, ref.version);
            if (source) {
              sourceDocuments.push(source);
              if (source.documentSchemaVersion === 5)
                sourceDocuments.push(
                  ...(source.localHandlers ?? []).map((handler) => handler.document),
                );
            } else legacyDependencies.add(id);
          }
        }
      }
    const checkSpecs = sourceDocuments.flatMap((document) =>
      document.documentSchemaVersion === 5 ? (document.scriptChecks ?? []) : [],
    );
    const checkAsset = (reference: { id: string; digest: string }, path: string) => {
      const asset = input.db
        .prepare("SELECT blob_digest FROM workflow_script_assets WHERE id=? AND digest=?")
        .get(reference.id, reference.digest) as { blob_digest: string } | undefined;
      try {
        if (!asset) throw new Error();
        const bytes = readFileSync(input.blobPath(asset.blob_digest));
        if (`sha256:${createHash("sha256").update(bytes).digest("hex")}` !== reference.digest)
          throw new Error();
        return bytes.toString("utf8");
      } catch {
        add(
          "script_asset_unavailable",
          "Publish this exact script through the authoring tool; its managed bytes are missing or do not match the reference.",
          path,
        );
      }
    };
    const checkCredentials = (
      credentials: readonly WorkflowScriptCredential[],
      authority: { mode: string; allowedIntegrationIds?: readonly string[] },
      path: string,
    ) => {
      for (const credential of credentials) {
        const binding = bindings.find((binding) => binding.id === credential.bindingId);
        if (
          !binding ||
          binding.integrationInstanceId !== credential.integrationId ||
          binding.hostId !== input.hostId ||
          binding.state !== "active" ||
          (binding.expiresAt && binding.expiresAt <= new Date().toISOString())
        )
          add(
            "connection_setup_required",
            `Connect ${credential.integrationId} on this daemon in Connections, then select its usable binding. Provider permissions remain unverified until exercised.`,
            path,
          );
        if (
          authority.mode !== "external_write" ||
          !authority.allowedIntegrationIds?.includes(credential.integrationId)
        )
          add(
            "script_credential_authority_missing",
            `Grant ${credential.integrationId} to this consuming step before using its binding.`,
            path,
          );
      }
    };
    const selected = new Set<string>();
    if (handlerId) {
      const handler = compilation.handlers.find((handler) => handler.key === `local:${handlerId}`);
      if (handler) selected.add(handler.version.workflowId);
      for (const document of documents)
        if (selected.has(document.id))
          for (const step of document.executable.steps) {
            if (step.kind === "invoke" || step.kind === "repeat")
              selected.add(`${step.target.workflowId}@${step.target.version}`);
          }
    }
    for (const document of documents.filter(
      (document) => !handlerId || selected.has(document.id),
    )) {
      issues.push(
        ...input
          .preflight({
            workflowId: document.id,
            executable: document.executable,
            layout,
            revision: 0,
            layoutRevision: 0,
            createdAt: "",
            updatedAt: "",
          })
          .map((issue) => ({
            ...issue,
            stage: "setup" as const,
            path: `${document.id}.${issue.path}`,
          })),
      );
      if (document.executable.documentSchemaVersion !== 5) continue;
      const scripts = [
        ...document.executable.steps
          .filter((step) => step.kind === "script")
          .map((step) => ({ ...step, path: `${document.id}.steps.${step.id}` })),
        ...document.executable.primitives.schedules
          .filter((schedule) => schedule.action.kind === "script")
          .map((schedule) => {
            if (schedule.action.kind !== "script") throw new Error("Expected poll script");
            return {
              ...schedule.action,
              id: schedule.id,
              kind: "script" as const,
              script: { kind: "asset" as const, reference: schedule.action.script },
              inputPorts: [],
              outputPorts: [{ id: "commit", schema: { type: "object" }, required: false }],
              path: `${document.id}.schedules.${schedule.id}`,
            };
          }),
      ];
      for (const script of scripts) {
        const profile = environments.find(
          (profile) =>
            profile.id === script.environment.id && profile.version === script.environment.version,
        );
        if (!profile)
          add(
            "script_environment_unavailable",
            "Select and prepare an available runtime profile.",
            script.path,
          );
        else {
          const digest = primitiveDigest(profile);
          try {
            if (
              readFileSync(
                join(input.dataDir, "workflow-scripts", "environments", digest.slice(7), "ready"),
                "utf8",
              ) !== digest
            )
              throw new Error();
          } catch {
            add(
              "script_environment_unprepared",
              `Prepare runtime ${profile.id}@${profile.version} before activation.`,
              script.path,
            );
          }
        }
        checkCredentials(
          script.credentials ?? [],
          script.authority ?? { mode: "read_only" },
          script.path,
        );
        const reference = script.script.kind === "asset" ? script.script.reference : undefined;
        const source = reference ? checkAsset(reference, script.path) : undefined;
        const spec = reference
          ? checkSpecs.find(
              (check) =>
                check.script.id === reference.id && check.script.digest === reference.digest,
            )
          : "generatedCheck" in script
            ? script.generatedCheck
            : undefined;
        const previous = input.workflows.getWorkflow(scopeId)?.activeVersion;
        const baseline = previous
          ? input.workflows.getWorkflowVersion(scopeId, previous)
          : undefined;
        const legacyUnchanged =
          baseline?.executable.documentSchemaVersion === 5 &&
          !input.workflows.getWorkflowVersionSource(scopeId, previous!) &&
          canonicalWorkflowJson(baseline.executable) === canonicalWorkflowJson(executable);
        if (!spec) {
          if (!legacyUnchanged && !legacyDependencies.has(document.id))
            add(
              "script_check_required",
              "Add an isolated fixture check for these exact script bytes. Schema validity alone does not verify execution.",
              script.path,
              "checks",
            );
          continue;
        }
        checkAsset(spec.harness, `${script.path}.check.harness`);
        for (const fixture of spec.fixtures)
          checkAsset(fixture.reference, `${script.path}.check.fixtures.${fixture.name}`);
        const checkProfile = environments.find(
          (environment) =>
            environment.id === spec.environment.id &&
            environment.version === spec.environment.version,
        );
        if (
          !checkProfile ||
          checkProfile.execution.kind !== "container" ||
          checkProfile.network !== "deny"
        )
          add(
            "script_check_blocked",
            "Choose a digest-pinned container check profile with network denied; host fallback is disabled.",
            script.path,
            "checks",
          );
        if (
          profile &&
          checkProfile &&
          (profile.runtime !== checkProfile.runtime ||
            canonicalWorkflowJson(profile.dependencies) !==
              canonicalWorkflowJson(checkProfile.dependencies))
        )
          add(
            "check_environment_incompatible",
            "Check and production profiles must use the same language and pinned dependency declaration.",
            script.path,
            "checks",
          );
        const ownerLoop = compilation.executable.steps.find(
          (step) =>
            step.kind === "event_loop" &&
            step.handlers.some(
              (handler) =>
                "workflowId" in handler.target && handler.target.workflowId === document.id,
            ),
        );
        const contract: WorkflowCheckContract = {
          outputPorts: script.outputPorts,
          ...(source && /WORKFLOW_CLI_PATH|workflowPrimitive|workflow_primitive/.test(source)
            ? { primitiveCallsRequired: true }
            : {}),
          ...(ownerLoop?.kind === "event_loop" &&
          script.outputPorts.some((port) => port.id === "workflowResult")
            ? {
                handler: { completion: ownerLoop.completion, outputPorts: ownerLoop.outputPorts },
                handlerState: document.executable.primitives.state,
              }
            : {}),
        };
        const requiredCases = script.path.includes(".schedules.")
          ? Object.keys(WORKFLOW_POLL_CHECK_SCENARIOS)
          : ownerLoop?.kind === "event_loop" && ownerLoop.completion.kind === "approval"
            ? ["approval_refresh", "events_during_execution"]
            : script.authority?.mode === "external_write" &&
                compilation.executable.steps.some(
                  (step) => step.kind === "event_loop" && step.completion.kind === "approval",
                )
              ? [
                  "missing_frozen_inputs",
                  "changed_source_head",
                  "conflicting_resource",
                  "retry",
                  "stable_date_version",
                  "uncertain_completion",
                ]
              : [];
        const missingCases = requiredCases.filter((name) => !spec.cases.includes(name));
        if (missingCases.length)
          add(
            "script_check_coverage_missing",
            `Add workflow-specific fixture cases: ${missingCases.join(", ")}.`,
            script.path,
            "checks",
          );
        // Runtime-produced bytes cannot be checked until the producing attempt publishes them.
        // The consuming step carries this immutable policy into its fenced live dispatch.
        if (!reference) continue;
        const check = { ...spec, script: reference };
        tasks.push({ check, contract });
        const receipt = input.checks.find(scopeId, check, contract);
        if (receipt) receipts.push(receipt);
        if (receipt?.status !== "passed")
          add(
            `script_check_${receipt?.status ?? "pending"}`,
            String(receipt?.result?.diagnostic ?? "The isolated script check has not passed."),
            script.path,
            "checks",
          );
      }
    }
    const preparation = !handlerId ? input.preparation?.(scopeId, executable) : undefined;
    for (const check of preparation ?? [])
      if (check.status === "blocked")
        add(
          "workflow_setup_required",
          check.message,
          check.id === "runtime"
            ? "executable.primitives.runtime"
            : `executable.triggers.${check.id}`,
        );
    const uniqueIssues = [
      ...new Map(issues.map((issue) => [canonicalWorkflowJson(issue), issue])).values(),
    ];
    const checkIssues = uniqueIssues.filter((issue) => issue.stage === "checks");
    const readiness: WorkflowAuthoringReadiness = {
      definition: uniqueIssues.some((issue) => issue.severity === "error" && !issue.stage)
        ? "invalid"
        : "valid",
      isolatedChecks: checkIssues.some((issue) => issue.code === "script_check_failed")
        ? "failed"
        : checkIssues.some((issue) => issue.code === "script_check_blocked")
          ? "blocked"
          : checkIssues.length
            ? "pending"
            : tasks.length
              ? "passed"
              : "not_required",
      providerVerification: "unverified",
      readyToActivate: !uniqueIssues.some((issue) => issue.severity === "error"),
      checks: [...new Map(receipts.map((receipt) => [receipt.id, receipt])).values()],
      ...(preparation ? { preparation } : {}),
    };
    return { issues: uniqueIssues, readiness, tasks };
  };
  return {
    validate,
    validateHandler: (
      scopeId: string,
      executable: WorkflowAuthoredExecutableDocument,
      layout: WorkflowLayout,
      handlerId: string,
    ) => validate(scopeId, executable, layout, handlerId),
    runChecks: async (
      scopeId: string,
      executable: WorkflowAuthoredExecutableDocument,
      layout?: WorkflowLayout,
    ) => {
      const validation = validate(scopeId, executable, layout);
      for (const task of validation.tasks)
        await input.checks.run(scopeId, task.check, task.contract);
      return validate(scopeId, executable, layout);
    },
  };
}
