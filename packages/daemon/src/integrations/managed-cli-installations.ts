import { randomUUID } from "node:crypto";
import type {
  ApproveManagedCliInstallationRequest,
  IntegrationRouteInventory,
  ManagedCliInstallationPlan,
  ManagedCliInstallationRequestRecord,
  ManagedCliInstallationReview,
} from "@agent-canvas/shared";
import type { createIntegrationCatalog } from "./catalog";
import {
  ManagedCliInstallationExecutionError,
  validateInstalledManagedCli,
  validateManagedCliInstallationPlan,
} from "./managed-cli-installation";

type Statement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

type Database = {
  prepare(sql: string): Statement;
};

export type ManagedCliInstallationExecutor = (
  plan: ManagedCliInstallationPlan,
) => Promise<IntegrationRouteInventory>;

type ApprovalVerifier = (
  origin: string,
  requestId: string,
  input: ApproveManagedCliInstallationRequest,
) => Promise<{ action: "install_software"; authorizationRequestId: string; targetHostId: string }>;

export function createManagedCliInstallations(options: {
  db: Database;
  hostId: string;
  catalog: ReturnType<typeof createIntegrationCatalog>;
  now: () => string;
  assertLocalWritable: (action: string) => void;
  execute: ManagedCliInstallationExecutor;
}) {
  let verifyApproval: ApprovalVerifier | undefined;
  const recoveredAt = options.now();
  options.db
    .prepare(
      `UPDATE managed_cli_installation_requests
       SET state = 'failed', failure_reason = ?, updated_at = ?, completed_at = ?
       WHERE state = 'installing' AND host_id = ?`,
    )
    .run(
      "Daemon stopped during installation; inspect the host and re-propose before retrying.",
      recoveredAt,
      recoveredAt,
      options.hostId,
    );

  const setApprovalVerifier = (verifier: ApprovalVerifier) => {
    if (verifyApproval) throw new Error("Managed CLI approval verifier is already configured.");
    verifyApproval = verifier;
  };
  const list = (): ManagedCliInstallationRequestRecord[] =>
    options.db
      .prepare(
        "SELECT * FROM managed_cli_installation_requests ORDER BY requested_at DESC, id DESC",
      )
      .all()
      .map((row) => installationFromRow(row as Record<string, unknown>));

  const get = (id: string): ManagedCliInstallationRequestRecord | undefined => {
    const row = options.db
      .prepare("SELECT * FROM managed_cli_installation_requests WHERE id = ?")
      .get(id);
    return row ? installationFromRow(row as Record<string, unknown>) : undefined;
  };

  const review = (id: string): ManagedCliInstallationReview => {
    const request = get(id);
    if (!request) throw new Error("Unknown managed CLI installation request.");
    const setupPlan = options.catalog.getSetupPlan(request.setupPlanId);
    const definition = setupPlan && options.catalog.getDefinition(setupPlan.definitionId);
    const plan = setupPlan?.managedCliInstallation;
    if (!setupPlan || !definition || !plan || plan.planDigest !== request.planDigest) {
      throw new Error("Managed CLI installation plan is unavailable or changed.");
    }
    return {
      request,
      integrationLabel: setupPlan.instanceLabel,
      provider: definition.label,
      plan: validateManagedCliInstallationPlan(plan),
    };
  };

  const request = (setupPlanId: string): ManagedCliInstallationRequestRecord => {
    options.assertLocalWritable("Request managed CLI installation");
    const plan = options.catalog.getSetupPlan(setupPlanId);
    if (
      !plan ||
      plan.hostId !== options.hostId ||
      plan.routeKind !== "managed_cli" ||
      !plan.blockers.includes("software_missing") ||
      !plan.managedCliInstallation
    ) {
      throw new Error("Setup plan has no installable managed CLI route on this host.");
    }
    const installation = validateManagedCliInstallationPlan(plan.managedCliInstallation);
    const existing = list().find(
      (candidate) =>
        candidate.setupPlanId === plan.id &&
        candidate.planDigest === installation.planDigest &&
        (candidate.state === "awaiting_user" || candidate.state === "installing"),
    );
    if (existing) return existing;
    const timestamp = options.now();
    const record: ManagedCliInstallationRequestRecord = {
      id: randomUUID(),
      setupPlanId: plan.id,
      hostId: options.hostId,
      planDigest: installation.planDigest,
      state: "awaiting_user",
      requestedAt: timestamp,
      updatedAt: timestamp,
    };
    options.db
      .prepare(
        `INSERT INTO managed_cli_installation_requests (
          id, setup_plan_id, host_id, plan_digest, state,
          installed_inventory_json, failure_reason, requested_at, updated_at,
          decided_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL, NULL)`,
      )
      .run(
        record.id,
        record.setupPlanId,
        record.hostId,
        record.planDigest,
        record.state,
        record.requestedAt,
        record.updatedAt,
      );
    return get(record.id)!;
  };

  const deny = (id: string): ManagedCliInstallationRequestRecord => {
    options.assertLocalWritable("Deny managed CLI installation");
    const record = get(id);
    if (!record || record.hostId !== options.hostId || record.state !== "awaiting_user") {
      throw new Error("Managed CLI installation is not awaiting a decision on this host.");
    }
    const timestamp = options.now();
    options.db
      .prepare(
        `UPDATE managed_cli_installation_requests
         SET state = 'denied', updated_at = ?, decided_at = ? WHERE id = ? AND state = 'awaiting_user'`,
      )
      .run(timestamp, timestamp, id);
    return get(id)!;
  };

  const install = async (
    origin: string,
    id: string,
    input: ApproveManagedCliInstallationRequest,
  ): Promise<ManagedCliInstallationRequestRecord> => {
    options.assertLocalWritable("Install managed CLI");
    const reviewed = review(id);
    if (reviewed.request.hostId !== options.hostId || reviewed.request.state !== "awaiting_user") {
      throw new Error("Managed CLI installation is not awaiting approval on this host.");
    }
    if (!verifyApproval) throw new Error("Managed CLI approval verification is unavailable.");
    const approval = await verifyApproval(origin, id, input);
    if (
      approval.action !== "install_software" ||
      approval.authorizationRequestId !== id ||
      approval.targetHostId !== reviewed.request.hostId
    ) {
      throw new Error("Managed CLI approval does not match this installation request.");
    }
    const decidedAt = options.now();
    const transition = options.db
      .prepare(
        `UPDATE managed_cli_installation_requests
         SET state = 'installing', updated_at = ?, decided_at = ?, failure_reason = NULL
         WHERE id = ? AND state = 'awaiting_user'`,
      )
      .run(decidedAt, decidedAt, id) as { changes?: number };
    if (transition.changes !== 1) throw new Error("Managed CLI installation decision raced.");
    try {
      const inventory = validateInstalledManagedCli(
        await options.execute(reviewed.plan),
        reviewed.plan,
      );
      const completedAt = options.now();
      const persisted = options.db
        .prepare(
          `UPDATE managed_cli_installation_requests
           SET state = 'installed', installed_inventory_json = ?, updated_at = ?, completed_at = ?
           WHERE id = ? AND state = 'installing'`,
        )
        .run(JSON.stringify(inventory), completedAt, completedAt, id) as { changes?: number };
      if (persisted.changes !== 1) {
        throw new Error("Managed CLI installation result could not be persisted atomically.");
      }
    } catch (error) {
      const completedAt = options.now();
      options.db
        .prepare(
          `UPDATE managed_cli_installation_requests
           SET state = 'failed', failure_reason = ?, updated_at = ?, completed_at = ?
           WHERE id = ? AND state = 'installing'`,
        )
        .run(
          error instanceof ManagedCliInstallationExecutionError
            ? error.message
            : "Installation failed or could not be verified; no unreviewed output was persisted.",
          completedAt,
          completedAt,
          id,
        );
      throw new Error("Managed CLI installation failed.", { cause: error });
    }
    return get(id)!;
  };

  const recordVersionDrift = (id: string): ManagedCliInstallationRequestRecord => {
    options.assertLocalWritable("Record managed CLI version drift");
    const record = get(id);
    if (!record || record.hostId !== options.hostId || record.state !== "installed") {
      throw new Error("Installed managed CLI record is unavailable on this host.");
    }
    const timestamp = options.now();
    options.db
      .prepare(
        `UPDATE managed_cli_installation_requests
         SET state = 'version_drift', updated_at = ?, failure_reason = ? WHERE id = ?`,
      )
      .run(
        timestamp,
        "Installed CLI inventory changed; create and approve a new immutable setup plan.",
        id,
      );
    return get(id)!;
  };

  const recordVersionDriftForSetupPlan = (
    setupPlanId: string,
  ): ManagedCliInstallationRequestRecord | undefined => {
    const record = list().find(
      (candidate) => candidate.setupPlanId === setupPlanId && candidate.state === "installed",
    );
    return record ? recordVersionDrift(record.id) : undefined;
  };

  return {
    list,
    get,
    review,
    request,
    deny,
    install,
    recordVersionDrift,
    recordVersionDriftForSetupPlan,
    setApprovalVerifier,
  };
}

function installationFromRow(row: Record<string, unknown>): ManagedCliInstallationRequestRecord {
  return {
    id: String(row.id),
    setupPlanId: String(row.setup_plan_id),
    hostId: String(row.host_id),
    planDigest: String(row.plan_digest),
    state: String(row.state) as ManagedCliInstallationRequestRecord["state"],
    installedInventory: row.installed_inventory_json
      ? JSON.parse(String(row.installed_inventory_json))
      : undefined,
    failureReason: row.failure_reason ? String(row.failure_reason) : undefined,
    requestedAt: String(row.requested_at),
    updatedAt: String(row.updated_at),
    decidedAt: row.decided_at ? String(row.decided_at) : undefined,
    completedAt: row.completed_at ? String(row.completed_at) : undefined,
  };
}
