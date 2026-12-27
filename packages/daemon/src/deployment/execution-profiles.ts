import type {
  DeploymentExecutionProfile,
  HostRecord,
  ProjectDeploymentRecord,
  StartSessionRequest,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import { DeploymentStore } from "./store";

export type DeploymentExecutionBinding = {
  profile: DeploymentExecutionProfile;
  projectId: string;
  contextId: string;
};
export class DeploymentExecutionProfiles {
  constructor(readonly store: DeploymentStore) {}
  list(memberId: string) {
    return this.store.db
      .prepare("SELECT value FROM deployment_execution_profiles")
      .all()
      .map((row) => JSON.parse((row as { value: string }).value) as DeploymentExecutionProfile)
      .filter(
        (profile) =>
          this.store.member(memberId).administrator ||
          (profile.enabled &&
            ["owner", "use"].includes(this.store.access("host", profile.hostId, memberId))),
      );
  }
  get(id: string) {
    const row = this.store.db
      .prepare("SELECT value FROM deployment_execution_profiles WHERE id = ?")
      .get(id) as { value: string } | undefined;
    if (!row) throw httpError(404, "Execution profile is unavailable.");
    return JSON.parse(row.value) as DeploymentExecutionProfile;
  }
  validate(memberId: string, value: DeploymentExecutionProfile) {
    if (!this.store.member(memberId).administrator)
      throw httpError(403, "Only administrators can manage execution profiles.");
    this.store.assert("host", value?.hostId, memberId, "owner");
    if (
      !value ||
      !/^[a-zA-Z0-9_-]{1,100}$/.test(value.id) ||
      typeof value.label !== "string" ||
      !value.label.trim() ||
      value.label.length > 160 ||
      typeof value.providerInstanceId !== "string" ||
      !["claude-code", "codex-cli"].includes(value.runtimeAdapter) ||
      value.authentication !== "host-login" ||
      value.runtimeMode !== "auto-accept-edits" ||
      typeof value.enabled !== "boolean" ||
      !Array.isArray(value.projectIds) ||
      !value.projectIds.length ||
      value.projectIds.length > 100 ||
      value.projectIds.some((id) => typeof id !== "string" || !id || id.length > 200)
    )
      throw httpError(400, "Invalid prepared-project execution profile.");
    const profile: DeploymentExecutionProfile = {
      id: value.id,
      label: value.label.trim(),
      hostId: value.hostId,
      providerInstanceId: value.providerInstanceId,
      runtimeAdapter: value.runtimeAdapter,
      authentication: "host-login",
      runtimeMode: "auto-accept-edits",
      enabled: value.enabled,
      projectIds: [...new Set(value.projectIds)],
    };
    return profile;
  }
  save(memberId: string, value: DeploymentExecutionProfile) {
    const profile = this.validate(memberId, value);
    this.store.db
      .prepare("INSERT OR REPLACE INTO deployment_execution_profiles VALUES (?, ?)")
      .run(profile.id, JSON.stringify(profile));
    return profile;
  }
  prepare(
    memberId: string,
    request: StartSessionRequest,
    hosts: HostRecord[],
    deployments: ProjectDeploymentRecord[],
  ) {
    const profile = this.get(request.deploymentExecutionProfileId ?? "");
    this.store.assert("host", profile.hostId, memberId, "use");
    if (!profile.enabled) throw httpError(403, "This execution profile is disabled.");
    const host = hosts.find((item) => item.id === profile.hostId);
    if (
      !host?.capabilities.some(
        (item) => item.id === "deployment.browser-execution.v1" && item.available,
      )
    )
      throw httpError(409, "Update the pilot worker before starting browser sessions.");
    if (
      (request.hostId && request.hostId !== profile.hostId) ||
      request.runtimeAdapter !== profile.runtimeAdapter ||
      (request.providerInstanceId && request.providerInstanceId !== profile.providerInstanceId) ||
      !request.projectId ||
      !profile.projectIds.includes(request.projectId)
    )
      throw httpError(403, "Choose an allowed prepared project and its execution profile.");
    const deployment = deployments.find(
      (item) =>
        !item.ownerSessionId &&
        item.hostId === profile.hostId &&
        item.projectId === request.projectId &&
        (!request.contextId || item.contextId === request.contextId),
    );
    if (!deployment) throw httpError(409, "This prepared project is unavailable on the worker.");
    const allowed = new Set([
      "deploymentExecutionProfileId",
      "hostId",
      "contextId",
      "projectId",
      "runtimeAdapter",
      "providerInstanceId",
      "title",
      "prompt",
      "mode",
      "launchOptions",
      "worktree",
    ]);
    if (
      Object.keys(request).some((key) => !allowed.has(key)) ||
      (request.mode !== undefined && request.mode !== "real") ||
      (request.worktree &&
        (request.worktree.create !== true ||
          request.worktree.branch ||
          request.worktree.baseRef)) ||
      (request.launchOptions &&
        Object.keys(request.launchOptions).some(
          (key) => !["model", "runtimeMode"].includes(key),
        )) ||
      (request.launchOptions?.runtimeMode &&
        request.launchOptions.runtimeMode !== profile.runtimeMode)
    )
      throw httpError(
        403,
        "Browser launches cannot override workspace, authentication or permission policy.",
      );
    request.hostId = profile.hostId;
    request.mode = "real";
    request.contextId = deployment.contextId;
    request.providerInstanceId = profile.providerInstanceId;
    request.worktree = { create: true };
    request.launchOptions = {
      ...(request.launchOptions?.model ? { model: request.launchOptions.model } : {}),
      runtimeMode: profile.runtimeMode,
    };
    return {
      profile,
      projectId: request.projectId,
      contextId: deployment.contextId,
    } satisfies DeploymentExecutionBinding;
  }
  bind(jobId: string, binding: DeploymentExecutionBinding) {
    const existing = this.job(jobId);
    if (existing && JSON.stringify(existing) !== JSON.stringify(binding))
      throw httpError(409, "This launch identity is already bound to another execution policy.");
    this.store.db
      .prepare("INSERT OR IGNORE INTO deployment_execution_bindings VALUES (?, ?, NULL)")
      .run(jobId, JSON.stringify(binding));
  }
  job(id: string): DeploymentExecutionBinding | undefined {
    const row = this.store.db
      .prepare("SELECT value FROM deployment_execution_bindings WHERE job_id = ?")
      .get(id) as { value: string } | undefined;
    return row ? JSON.parse(row.value) : undefined;
  }
  attach(jobId: string, sessionId: string) {
    this.store.db
      .prepare("UPDATE deployment_execution_bindings SET session_id = ? WHERE job_id = ?")
      .run(sessionId, jobId);
  }
  session(id: string): DeploymentExecutionBinding | undefined {
    const row = this.store.db
      .prepare("SELECT value FROM deployment_execution_bindings WHERE session_id = ?")
      .get(id) as { value: string } | undefined;
    return row ? JSON.parse(row.value) : undefined;
  }
}
