import {
  canonicalWorkflowJson,
  isValidTransportForKind,
  type ProviderTransport,
  type WorkflowActor,
  type WorkflowExecutionProfile,
} from "@agent-canvas/shared";
import { createHash } from "node:crypto";

type ProfileDatabase = {
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): unknown;
  };
};

export class WorkflowExecutionProfileStoreError extends Error {
  constructor(
    readonly code: "invalid" | "immutable",
    message: string,
  ) {
    super(message);
    this.name = "WorkflowExecutionProfileStoreError";
  }
}

function digest(value: unknown) {
  return createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex");
}

function fromRow(row: Record<string, unknown>): WorkflowExecutionProfile {
  const profile: WorkflowExecutionProfile = {
    id: String(row.id),
    version: Number(row.version),
    title: String(row.title),
    providerInstanceId: String(row.provider_instance_id),
    providerTransport: String(row.provider_transport),
    providerConfigDigest: String(row.provider_config_digest),
    runtimeAdapter: String(row.runtime_adapter) as WorkflowExecutionProfile["runtimeAdapter"],
    runtimeMode: String(row.runtime_mode) as WorkflowExecutionProfile["runtimeMode"],
    model: String(row.model),
    digest: String(row.digest),
    createdBy: JSON.parse(String(row.created_by_json)) as WorkflowActor,
    createdAt: String(row.created_at),
  };
  const expectedDigest = workflowExecutionProfileDigest({
    id: profile.id,
    version: profile.version,
    title: profile.title,
    providerInstanceId: profile.providerInstanceId,
    providerTransport: profile.providerTransport,
    providerConfigDigest: profile.providerConfigDigest,
    runtimeAdapter: profile.runtimeAdapter,
    runtimeMode: profile.runtimeMode,
    model: profile.model,
  });
  if (profile.digest !== expectedDigest) {
    throw new WorkflowExecutionProfileStoreError(
      "invalid",
      `Workflow execution profile ${profile.id}@${profile.version} failed its immutable digest check.`,
    );
  }
  return profile;
}

export function workflowExecutionProfileDigest(
  profile: Omit<WorkflowExecutionProfile, "digest" | "createdBy" | "createdAt">,
) {
  return digest(profile);
}

export function createWorkflowExecutionProfileStore({
  db,
  now = () => new Date().toISOString(),
}: {
  db: ProfileDatabase;
  now?: () => string;
}) {
  const get = (id: string, version: number) => {
    const row = db
      .prepare("SELECT * FROM workflow_execution_profiles WHERE id = ? AND version = ?")
      .get(id, version) as Record<string, unknown> | undefined;
    return row ? fromRow(row) : undefined;
  };

  const list = () =>
    db
      .prepare("SELECT * FROM workflow_execution_profiles ORDER BY id, version")
      .all()
      .map((row) => fromRow(row as Record<string, unknown>));

  const create = (input: {
    id: string;
    version: number;
    title: string;
    providerInstanceId: string;
    providerTransport: string;
    providerConfigDigest: string;
    runtimeAdapter: WorkflowExecutionProfile["runtimeAdapter"];
    runtimeMode: WorkflowExecutionProfile["runtimeMode"];
    model: string;
    actor: WorkflowActor;
  }) => {
    const core = {
      id: input.id.trim(),
      version: input.version,
      title: input.title.trim(),
      providerInstanceId: input.providerInstanceId.trim(),
      providerTransport: input.providerTransport.trim(),
      providerConfigDigest: input.providerConfigDigest.trim(),
      runtimeAdapter: input.runtimeAdapter,
      runtimeMode: input.runtimeMode,
      model: input.model.trim(),
    };
    if (
      !core.id ||
      !core.title ||
      !core.providerInstanceId ||
      !core.providerTransport ||
      !core.model ||
      !/^[a-f0-9]{64}$/u.test(core.providerConfigDigest) ||
      !Number.isInteger(core.version) ||
      core.version < 1
    ) {
      throw new WorkflowExecutionProfileStoreError(
        "invalid",
        "Workflow execution profile identity, version, title, and provider are required.",
      );
    }
    if (
      !isValidTransportForKind(core.runtimeAdapter, core.providerTransport as ProviderTransport)
    ) {
      throw new WorkflowExecutionProfileStoreError(
        "invalid",
        `Unsupported provider transport ${core.providerTransport} for ${core.runtimeAdapter}.`,
      );
    }
    if (!input.actor.id.trim()) {
      throw new WorkflowExecutionProfileStoreError(
        "invalid",
        "Workflow execution profile actor is required.",
      );
    }
    const profile: WorkflowExecutionProfile = {
      ...core,
      digest: workflowExecutionProfileDigest(core),
      createdBy: input.actor,
      createdAt: now(),
    };
    const existing = get(profile.id, profile.version);
    if (existing) {
      if (existing.digest !== profile.digest) {
        throw new WorkflowExecutionProfileStoreError(
          "immutable",
          `Workflow execution profile ${profile.id}@${profile.version} is immutable.`,
        );
      }
      return existing;
    }
    db.prepare(
      `INSERT INTO workflow_execution_profiles
       (id, version, title, provider_instance_id, provider_transport, provider_config_digest, runtime_adapter, runtime_mode, model, digest,
        created_by_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      profile.id,
      profile.version,
      profile.title,
      profile.providerInstanceId,
      profile.providerTransport,
      profile.providerConfigDigest,
      profile.runtimeAdapter,
      profile.runtimeMode,
      profile.model,
      profile.digest,
      canonicalWorkflowJson(profile.createdBy),
      profile.createdAt,
    );
    return profile;
  };

  return { create, get, list };
}

export type WorkflowExecutionProfileStore = ReturnType<typeof createWorkflowExecutionProfileStore>;
