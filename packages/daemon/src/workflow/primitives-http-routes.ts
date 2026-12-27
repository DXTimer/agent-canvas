import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import {
  workflowPrimitiveDiscovery,
  workflowStateAddressSchema,
  workflowStateCommitSchema,
  workflowPrimitiveEventSchema,
  workflowScriptEnvironmentSchema,
  workflowScriptReferenceSchema,
  workflowPrimitiveDeploymentRequestSchema,
  workflowPrimitiveDeploymentStatusRequestSchema,
  type WorkflowActor,
  type WorkflowPrimitiveInstance,
} from "@agent-canvas/shared";
import { httpError, readBoundedBody, readValidatedJson, sendJson } from "../http";
import { WorkflowPrimitiveError, type WorkflowPrimitivesStore } from "./primitives-store";
import type { WorkflowScriptRuntime } from "./script-runtime";
import type { WorkflowExecutionStore } from "./execution-store";
import type { WorkflowPrimitiveDeploymentActions } from "./primitive-deployment-actions";

const prefix = "/api/workflow-primitives";
const bodyLimit = 1024 * 1024;
export type WorkflowPrimitiveHttpActions = {
  store: WorkflowPrimitivesStore;
  scripts: WorkflowScriptRuntime;
  runs: WorkflowExecutionStore;
  deployments: WorkflowPrimitiveDeploymentActions;
  assertWritable: (action: string) => void;
  wake: () => void;
  resume: (
    runId: string,
    actor: WorkflowActor,
    reason: string,
  ) => Promise<WorkflowPrimitiveInstance>;
  closeAndResumeBacklog: (
    runId: string,
    actor: WorkflowActor,
    reason: string,
  ) => Promise<WorkflowPrimitiveInstance>;
};
export async function enforceWorkflowPrimitiveBodyLimit(request: IncomingMessage, url: URL) {
  if (
    (url.pathname === prefix || url.pathname.startsWith(`${prefix}/`)) &&
    ["POST", "PATCH", "PUT", "DELETE"].includes(request.method ?? "")
  )
    await readBoundedBody(request, bodyLimit);
}
function actor(request: IncomingMessage): WorkflowActor {
  const host = request.headers["x-agent-canvas-host-id"];
  if (typeof host === "string" && host.trim()) return { kind: "system", id: `host:${host.trim()}` };
  const value = request.headers["x-agent-canvas-actor-id"];
  return {
    kind: "human",
    id: typeof value === "string" && value.trim() ? value.trim() : "local-control",
  };
}
export async function handleWorkflowPrimitiveHttpRoute({
  request,
  response,
  url,
  actions,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actions: WorkflowPrimitiveHttpActions;
}) {
  if (!url.pathname.startsWith(`${prefix}/`)) return false;
  const parts = url.pathname
    .slice(prefix.length + 1)
    .split("/")
    .map(decodeURIComponent);
  const [workflowId, operation] = parts;
  if (!workflowId) return false;
  try {
    if (request.method === "GET" && workflowId === "capabilities") {
      sendJson(response, {
        ...workflowPrimitiveDiscovery(),
        environments: actions.scripts.listEnvironments(),
      });
      return true;
    }
    if (request.method === "GET" && !operation) {
      const instances = actions.store.listInstances(workflowId);
      const environments = await Promise.all(
        actions.scripts
          .listEnvironments()
          .map((profile) => actions.scripts.inspectEnvironment(profile)),
      );
      const scripts = actions.scripts.listExecutions(workflowId).map((row) => ({
        id: row.id,
        ...(row.run_id ? { runId: row.run_id } : {}),
        ...(row.step_id ? { stepId: row.step_id } : {}),
        state: row.state,
        scriptDigest: row.script_digest,
        environmentDigest: row.environment_digest,
        ...(row.process_identity_json
          ? { processIdentity: JSON.parse(String(row.process_identity_json)) }
          : {}),
        ...(row.result_json ? { result: JSON.parse(String(row.result_json)) } : {}),
        logs: (actions.scripts.listLogs(String(row.id)) as Array<Record<string, unknown>>).map(
          (log) => ({
            stream: log.stream,
            ordinal: log.ordinal,
            blobDigest: log.blob_digest,
            sizeBytes: log.size_bytes,
          }),
        ),
      }));
      sendJson(response, {
        workflowId,
        deployments: actions.deployments.list(workflowId),
        environments,
        scripts,
        state: actions.store.listState(workflowId),
        schedules: actions.store.listSchedules(workflowId),
        instances: instances.map((instance) => ({
          ...instance,
          inbox: actions.store.inbox(instance.runId),
          backlog: actions.store.backlog(instance.workflowId, instance.key),
          approval: actions.store.approval(instance.runId),
          artifacts: actions.store.listArtifacts(instance.runId),
          handlers: actions.store.listHandlerAttempts(instance.runId),
        })),
      });
      return true;
    }
    if (request.method === "POST" && operation === "script-content") {
      const reference = await readValidatedJson(request, workflowScriptReferenceSchema, bodyLimit);
      sendJson(response, {
        content: (await actions.scripts.readScript(reference)).toString("utf8"),
        digest: reference.digest,
      });
      return true;
    }
    if (request.method === "GET" && operation === "logs") {
      const [, , executionId, digest] = parts;
      if (
        !executionId ||
        !digest ||
        !actions.scripts.listExecutions(workflowId).some((row) => row.id === executionId) ||
        !(actions.scripts.listLogs(executionId) as Array<Record<string, unknown>>).some(
          (log) => log.blob_digest === digest,
        )
      )
        throw httpError(404, "Execution log is unavailable.");
      sendJson(response, {
        content: (await actions.scripts.readBlob(digest)).toString("utf8"),
        digest,
      });
      return true;
    }
    if (request.method === "GET" && operation === "artifacts") {
      const [, , runId, name, revision] = parts;
      if (
        !runId ||
        !name ||
        !revision ||
        actions.store.getInstance(runId)?.workflowId !== workflowId
      )
        throw httpError(404, "Artifact run is unavailable.");
      const artifact = actions.store
        .listArtifacts(runId)
        .find((artifact) => artifact.name === name && artifact.revision === Number(revision));
      if (!artifact) throw httpError(404, "Artifact revision is unavailable.");
      const content = await actions.scripts.readBlob(artifact.blobDigest);
      sendJson(response, {
        content: content.toString("utf8"),
        digest: artifact.digest,
        mediaType: artifact.mediaType,
      });
      return true;
    }
    if (request.method === "POST" && operation === "history") {
      const address = await readValidatedJson(request, workflowStateAddressSchema, bodyLimit);
      if (address.workflowId !== workflowId)
        throw httpError(403, "State address belongs to another workflow.");
      sendJson(response, { history: actions.store.history(address) });
      return true;
    }
    if (request.method !== "POST") return false;
    actions.assertWritable("Update workflow primitives");
    if (operation === "deploy") {
      const input = await readValidatedJson(
        request,
        workflowPrimitiveDeploymentRequestSchema,
        bodyLimit,
      );
      sendJson(response, await actions.deployments.deploy(workflowId, input, actor(request)));
      actions.wake();
      return true;
    }
    if (operation === "deployment-status") {
      const input = await readValidatedJson(
        request,
        workflowPrimitiveDeploymentStatusRequestSchema,
        bodyLimit,
      );
      sendJson(response, await actions.deployments.setEnabled(workflowId, input, actor(request)));
      actions.wake();
      return true;
    }
    if (operation === "resume" || operation === "close-and-resume-backlog") {
      const input = await readValidatedJson(
        request,
        z.object({ runId: z.string().min(1), reason: z.string().trim().min(1).max(4000) }).strict(),
        bodyLimit,
      );
      if (actions.store.getInstance(input.runId)?.workflowId !== workflowId)
        throw httpError(404, "Persistent run is unavailable.");
      sendJson(
        response,
        await (operation === "resume" ? actions.resume : actions.closeAndResumeBacklog)(
          input.runId,
          actor(request),
          input.reason,
        ),
      );
      actions.wake();
      return true;
    }
    if (operation === "commit") {
      const commit = await readValidatedJson(request, workflowStateCommitSchema, bodyLimit);
      if (commit.workflowId !== workflowId || commit.acknowledge)
        throw httpError(
          403,
          "Manual edits cannot acknowledge runtime events or write another workflow.",
        );
      if (!commit.reason?.trim())
        throw httpError(422, "An audit reason is required for a manual state edit.");
      sendJson(response, actions.store.commit(commit, actor(request)));
      actions.wake();
      return true;
    }
    if (operation === "events") {
      const event = await readValidatedJson(request, workflowPrimitiveEventSchema, bodyLimit);
      if (event.workflowId !== workflowId)
        throw httpError(403, "Event belongs to another workflow.");
      sendJson(response, actions.store.deliver(event), 202);
      actions.wake();
      return true;
    }
    if (operation === "scripts") {
      const input = await readValidatedJson(
        request,
        z
          .object({
            id: z.string().min(1).max(128),
            source: z.string().max(bodyLimit),
            mediaType: z.string().max(256).default("text/plain"),
          })
          .strict(),
        bodyLimit,
      );
      sendJson(
        response,
        await actions.scripts.publish(`${workflowId}:${input.id}`, input.source, input.mediaType),
        201,
      );
      return true;
    }
    if (operation === "environments") {
      const input = await readValidatedJson(request, workflowScriptEnvironmentSchema, bodyLimit);
      sendJson(response, actions.scripts.publishEnvironment(input), 201);
      return true;
    }
    if (operation === "prepare") {
      const reference = await readValidatedJson(
        request,
        z.object({ id: z.string().min(1), version: z.number().int().positive() }).strict(),
        bodyLimit,
      );
      await actions.scripts.prepare(reference);
      sendJson(response, { ...reference, status: "ready" });
      return true;
    }
    if (operation === "schedules") {
      const input = await readValidatedJson(
        request,
        z.object({ id: z.string().min(1), enabled: z.boolean() }).strict(),
        bodyLimit,
      );
      actions.store.setScheduleEnabled(workflowId, input.id, input.enabled, actor(request));
      sendJson(response, { schedules: actions.store.listSchedules(workflowId) });
      actions.wake();
      return true;
    }
    if (operation === "reconcile-schedule") {
      const input = await readValidatedJson(
        request,
        z
          .object({
            id: z.string().min(1),
            fence: z.string().min(1),
            reason: z.string().trim().min(1).max(4000),
          })
          .strict(),
        bodyLimit,
      );
      actions.store.recoverSchedule(
        workflowId,
        input.id,
        input.fence,
        actor(request),
        input.reason,
      );
      sendJson(response, { schedules: actions.store.listSchedules(workflowId) });
      return true;
    }
    return false;
  } catch (error) {
    if (error instanceof WorkflowPrimitiveError)
      throw httpError(
        error.code === "unknown" ? 404 : error.code === "invalid" ? 422 : 409,
        error.message,
      );
    throw error;
  }
}
