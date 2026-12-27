import { randomUUID } from "node:crypto";
import {
  canonicalWorkflowJson,
  validateWorkflowHandlerResult,
  validateWorkflowJsonValue,
  workflowScriptCheckSchema,
  type WorkflowScriptCheck,
  type WorkflowScriptCheckReceipt,
  type WorkflowEventLoopStep,
  type WorkflowPortDefinition,
  WORKFLOW_PRIMITIVES_CAPABILITIES,
  workflowStateAddressSchema,
  workflowStateCommitSchema,
} from "@agent-canvas/shared";
import { primitiveDigest, type WorkflowPrimitivesDatabase } from "./primitives-store";
import type { WorkflowScriptResult, WorkflowScriptRuntime } from "./script-runtime";

export type WorkflowCheckContract = {
  outputPorts: readonly WorkflowPortDefinition[];
  handler?: Pick<WorkflowEventLoopStep, "completion" | "outputPorts">;
  handlerState?: readonly import("@agent-canvas/shared").WorkflowStateDeclaration[];
  primitiveCallsRequired?: boolean;
};
type Row = Record<string, unknown>;
const decode = (row: Row): WorkflowScriptCheckReceipt => ({
  id: String(row.id),
  scopeId: String(row.scope_id),
  requestDigest: String(row.request_digest),
  request: JSON.parse(String(row.request_json)).check,
  status: row.status as WorkflowScriptCheckReceipt["status"],
  ...(row.execution_id ? { executionId: String(row.execution_id) } : {}),
  ...(row.result_json ? { result: JSON.parse(String(row.result_json)) } : {}),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

/** The supplied runtime has no credential resolver or state/event bridge. */
export function createWorkflowScriptChecks(input: {
  db: WorkflowPrimitivesDatabase;
  scripts: WorkflowScriptRuntime;
  now?: () => string;
}) {
  const { db, scripts } = input;
  const now = input.now ?? (() => new Date().toISOString());
  const active = new Map<string, Promise<WorkflowScriptCheckReceipt>>();
  const get = (id: string) => {
    const row = db.prepare("SELECT * FROM workflow_script_checks WHERE id=?").get(id) as
      | Row
      | undefined;
    return row ? decode(row) : undefined;
  };
  const resolve = (check: WorkflowScriptCheck, contract: WorkflowCheckContract) => {
    const environment = scripts
      .listEnvironments()
      .find(
        (item) => item.id === check.environment.id && item.version === check.environment.version,
      );
    return {
      environment,
      digest: primitiveDigest({
        check,
        contract,
        environment: environment ?? null,
        protocolVersion: 2,
      }),
    };
  };
  const find = (scopeId: string, check: WorkflowScriptCheck, contract: WorkflowCheckContract) => {
    const { digest } = resolve(check, contract);
    const row = db
      .prepare(
        "SELECT * FROM workflow_script_checks WHERE scope_id=? AND request_digest=? ORDER BY rowid DESC LIMIT 1",
      )
      .get(scopeId, digest) as Row | undefined;
    return row ? decode(row) : undefined;
  };
  const finish = (id: string, status: WorkflowScriptCheckReceipt["status"], result: unknown) => {
    db.prepare(
      "UPDATE workflow_script_checks SET status=?,result_json=?,updated_at=? WHERE id=? AND status='running'",
    ).run(status, canonicalWorkflowJson(result), now(), id);
    return get(id)!;
  };
  const verify = (
    check: WorkflowScriptCheck,
    contract: WorkflowCheckContract,
    result: WorkflowScriptResult,
  ) => {
    if (result.status !== "succeeded") {
      const reason = result.timedOut
        ? "The isolated check exceeded its profile timeout."
        : (result.error ?? `Check execution ${result.status}.`);
      throw new Error(`${reason}${result.stderr ? `\n${result.stderr.slice(-2000)}` : ""}`);
    }
    const outputs = result.outputs;
    if (!outputs || !Array.isArray(outputs.cases))
      throw new Error(
        "The fixture harness must return {passed:true,cases:[{name,passed,outputs}]}.",
      );
    const cases = outputs.cases as Array<{
      name: string;
      passed: boolean;
      outputs?: Record<string, unknown>;
      expectedFailure?: boolean;
      message?: string;
    }>;
    if (
      cases.some(
        (item) => !item || typeof item.name !== "string" || typeof item.passed !== "boolean",
      )
    )
      throw new Error("Each fixture case must include a name and boolean passed result.");
    const failures = cases.filter((item) => item && item.passed !== true);
    if (failures.length)
      throw new Error(
        `Fixture cases failed: ${failures
          .slice(0, 3)
          .map(
            (item) =>
              `${String(item.name).slice(0, 200)}${typeof item.message === "string" ? `: ${item.message.slice(0, 1000)}` : ""}`,
          )
          .join("; ")}. Full results and logs are retained in this check receipt.`,
      );
    if (outputs.passed !== true)
      throw new Error(
        "The fixture harness reported failure. Inspect its retained results and logs.",
      );
    if (new Set(cases.map((item) => item.name)).size !== cases.length)
      throw new Error("Fixture case names must be unique.");
    for (const name of check.cases)
      if (!cases.some((item) => item.name === name && item.passed === true))
        throw new Error(`Required fixture case did not pass: ${name}`);
    const schema = {
      type: "object",
      properties: Object.fromEntries(contract.outputPorts.map((port) => [port.id, port.schema])),
      required: contract.outputPorts.filter((port) => port.required).map((port) => port.id),
      additionalProperties: false,
    };
    for (const item of cases) {
      if (!item.passed) throw new Error(`Fixture case failed: ${item.name}`);
      if (
        item.expectedFailure &&
        [
          "retry",
          "stable_date_version",
          "changed_source_head",
          "approval_refresh",
          "events_during_execution",
          "complete_range",
          "equal_cursors",
          "late_equal_cursor",
          "initialization",
          "atomic_cursor_delivery",
        ].includes(item.name)
      )
        throw new Error(
          `Case ${item.name} must exercise successful production output, not only an expected failure.`,
        );
      const calls = (
        item as typeof item & {
          primitiveCalls?: Array<{ operation: string; request: Record<string, unknown> }>;
        }
      ).primitiveCalls;
      if (contract.primitiveCallsRequired && !item.expectedFailure && !calls?.length)
        throw new Error(
          `Case ${item.name} must report primitiveCalls from its fixture adapter so the engine can check the actual runtime protocol.`,
        );
      for (const call of calls ?? []) {
        if (
          !(WORKFLOW_PRIMITIVES_CAPABILITIES.scriptOperations as readonly string[]).includes(
            call.operation,
          )
        )
          throw new Error(
            `Case ${item.name}: unknown runtime primitive ${call.operation}. Use the exact discovered operation name.`,
          );
        if (call.operation === "state.read" || call.operation === "state.history")
          workflowStateAddressSchema.parse(call.request.address);
        if (call.operation === "state.commit") workflowStateCommitSchema.parse(call.request);
      }
      if (item.expectedFailure) continue;
      if (!item.outputs)
        throw new Error(`Case ${item.name} must report the production script's structured output.`);
      const issues = validateWorkflowJsonValue(schema, item.outputs, `cases.${item.name}.outputs`);
      if (issues.length)
        throw new Error(issues.map((issue) => `${issue.path}: ${issue.message}`).join(" "));
      if (contract.handler)
        validateWorkflowHandlerResult(item.outputs, contract.handler, contract.handlerState);
    }
  };
  const run = async (
    scopeId: string,
    raw: WorkflowScriptCheck,
    contract: WorkflowCheckContract,
    retry = false,
  ): Promise<WorkflowScriptCheckReceipt> => {
    const check = workflowScriptCheckSchema.parse(raw);
    const resolved = resolve(check, contract);
    const evidence = () => ({
      sourceDigest: check.script.digest,
      harnessDigest: check.harness.digest,
      fixtureDigests: check.fixtures.map((fixture) => fixture.reference.digest),
      ...(resolved.environment
        ? {
            environmentDigest: primitiveDigest(resolved.environment),
            dependencyDigest: primitiveDigest(resolved.environment.dependencies),
          }
        : {}),
      providerVerification: "unverified",
    });
    const prior = find(scopeId, check, contract);
    if (prior && (!retry || prior.status === "running")) {
      const running = active.get(prior.id);
      if (running) return running;
      if (prior.status === "running") {
        const execution = prior.executionId
          ? (scripts.inspect(prior.executionId) as Row | undefined)
          : undefined;
        if (execution?.result_json) {
          const result = JSON.parse(String(execution.result_json)) as WorkflowScriptResult;
          try {
            verify(check, contract, result);
            return finish(prior.id, "passed", { ...evidence(), execution: result });
          } catch (error) {
            return finish(prior.id, "failed", {
              ...evidence(),
              diagnostic: String(error),
              execution: result,
            });
          }
        }
        return finish(prior.id, "blocked", {
          ...evidence(),
          diagnostic:
            "Check execution was interrupted. Inspect its attempt and explicitly retry the check.",
        });
      }
      return prior;
    }
    const id = randomUUID();
    const executionId = `check-${id}`;
    const at = now();
    db.prepare(
      "INSERT INTO workflow_script_checks(id,scope_id,request_digest,request_json,status,execution_id,created_at,updated_at) VALUES(?,?,?,?,'running',?,?,?)",
    ).run(
      id,
      scopeId,
      resolved.digest,
      canonicalWorkflowJson({ check, contract }),
      executionId,
      at,
      at,
    );
    const work = (async () => {
      const profile = resolved.environment;
      if (!profile || profile.execution.kind !== "container" || profile.network !== "deny")
        return finish(id, "blocked", {
          ...evidence(),
          diagnostic:
            "Select an available digest-pinned container check profile with network denied. Host fallback is disabled.",
        });
      try {
        await scripts.readScript(check.script);
        await scripts.readScript(check.harness);
        for (const fixture of check.fixtures) await scripts.readScript(fixture.reference);
        const extension = {
          bun: "ts",
          node: "mjs",
          python3: "py",
          bash: "sh",
          sh: "sh",
          executable: "txt",
        }[profile.runtime];
        const sourceName = `production.${extension}`;
        const names = new Set([sourceName]);
        for (const fixture of check.fixtures) {
          if (names.has(fixture.name)) throw new Error("Duplicate check asset filename.");
          names.add(fixture.name);
        }
        const result = await scripts.execute({
          id: executionId,
          attemptFence: id,
          script: check.harness,
          environment: check.environment,
          authority: { mode: "read_only" },
          inputs: {
            sourcePath: `/script/${sourceName}`,
            sourceDigest: check.script.digest,
            fixtures: check.fixtures.map((fixture) => ({
              name: fixture.name,
              path: `/script/${fixture.name}`,
              digest: fixture.reference.digest,
            })),
            cases: check.cases,
          },
          checkAssets: [{ name: sourceName, reference: check.script }, ...check.fixtures],
        });
        if (get(id)?.status === "cancelled") return get(id)!;
        try {
          verify(check, contract, result);
          return finish(id, "passed", { ...evidence(), execution: result });
        } catch (error) {
          return finish(id, result.status === "cancelled" ? "cancelled" : "failed", {
            ...evidence(),
            diagnostic: String(error),
            execution: result,
          });
        }
      } catch (error) {
        return finish(id, "blocked", {
          ...evidence(),
          diagnostic: error instanceof Error ? error.message : String(error),
        });
      }
    })();
    active.set(id, work);
    try {
      return await work;
    } finally {
      active.delete(id);
    }
  };
  return {
    get,
    find,
    run,
    retry: async (scopeId: string, id: string) => {
      const row = db
        .prepare("SELECT * FROM workflow_script_checks WHERE id=? AND scope_id=?")
        .get(id, scopeId) as Row | undefined;
      if (!row) throw new Error("Check is outside this authoring scope.");
      const request = JSON.parse(String(row.request_json));
      return run(scopeId, request.check, request.contract, true);
    },
    list: (scopeId: string) =>
      (
        db
          .prepare("SELECT * FROM workflow_script_checks WHERE scope_id=? ORDER BY created_at")
          .all(scopeId) as Row[]
      ).map(decode),
    cancel: (scopeId: string, id: string) => {
      const check = get(id);
      if (!check || check.scopeId !== scopeId)
        throw new Error("Check is outside this authoring scope.");
      if (check.status !== "running") return check;
      if (check.executionId && scripts.inspect(check.executionId))
        scripts.cancel(check.executionId, id);
      return finish(id, "cancelled", { diagnostic: "Check cancelled by its author." });
    },
  };
}
export type WorkflowScriptChecks = ReturnType<typeof createWorkflowScriptChecks>;
