import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type {
  IntegrationAuthorizationRequestRecord,
  IntegrationAuthorizationRequestResponse,
  IntegrationAuthorizationRequirementRecord,
} from "@agent-canvas/shared";
import { stableId } from "../system/ids";
import type { createIntegrationCatalog } from "./catalog";

type Statement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

type Database = {
  exec(sql: string): unknown;
  prepare(sql: string): Statement;
};

type AuthorizationOptions = {
  db: Database;
  catalog: ReturnType<typeof createIntegrationCatalog>;
  now: () => string;
  assertLocalWritable: (action: string) => void;
  requestTtlMs?: number;
  onRequestChanged?: (request: IntegrationAuthorizationRequestRecord) => void;
};

export function createIntegrationAuthorizations(options: AuthorizationOptions) {
  const requestTtlMs = options.requestTtlMs ?? 24 * 60 * 60_000;

  const refreshExpired = () => {
    const timestamp = options.now();
    const expiring = options.db
      .prepare(
        `SELECT id FROM integration_authorization_requests
         WHERE state = 'awaiting_user' AND expires_at <= ?`,
      )
      .all(timestamp) as Array<{ id: string }>;
    options.db
      .prepare(
        `UPDATE integration_authorization_requests
         SET state = 'expired', updated_at = ?
         WHERE state = 'awaiting_user' AND expires_at <= ?`,
      )
      .run(timestamp, timestamp);
    for (const row of expiring) {
      const request = getRequestWithoutRefresh(String(row.id));
      if (request) options.onRequestChanged?.(request);
    }
  };

  const getRequestWithoutRefresh = (id: string) => {
    const row = options.db
      .prepare("SELECT * FROM integration_authorization_requests WHERE id = ?")
      .get(id);
    return row ? requestFromRow(row as Record<string, unknown>) : undefined;
  };

  const listRequests = (): IntegrationAuthorizationRequestRecord[] => {
    refreshExpired();
    return options.db
      .prepare("SELECT * FROM integration_authorization_requests ORDER BY created_at DESC, id DESC")
      .all()
      .map((row) => requestFromRow(row as Record<string, unknown>));
  };

  const getRequest = (id: string): IntegrationAuthorizationRequestRecord | undefined => {
    refreshExpired();
    const row = options.db
      .prepare("SELECT * FROM integration_authorization_requests WHERE id = ?")
      .get(id);
    return row ? requestFromRow(row as Record<string, unknown>) : undefined;
  };

  const listRequirements = (setupPlanId?: string): IntegrationAuthorizationRequirementRecord[] =>
    options.db
      .prepare(
        setupPlanId
          ? "SELECT * FROM integration_authorization_requirements WHERE setup_plan_id = ? ORDER BY authorization_profile_id ASC"
          : "SELECT * FROM integration_authorization_requirements ORDER BY created_at DESC, id DESC",
      )
      .all(...(setupPlanId ? [setupPlanId] : []))
      .map((row) => requirementFromRow(row as Record<string, unknown>));

  const createRequest = (
    setupPlanId: string,
    input: { cancelHandleDigest?: string } = {},
  ): IntegrationAuthorizationRequestResponse => {
    options.assertLocalWritable("Request integration authorization");
    refreshExpired();
    const requestedCancelDigest = validateCancelHandleDigest(input.cancelHandleDigest);
    const plan = options.catalog.getSetupPlan(setupPlanId);
    if (!plan) throw new Error(`Unknown integration setup plan: ${setupPlanId}`);
    if (plan.hostId !== options.catalog.hostId) {
      throw new Error("Integration authorization must be requested on the setup plan's host.");
    }
    if (
      plan.blockers.includes("route_not_implemented") ||
      plan.blockers.includes("software_missing")
    ) {
      throw new Error("The selected integration route is not ready for authorization.");
    }
    const existingRow = options.db
      .prepare(
        `SELECT * FROM integration_authorization_requests
         WHERE setup_plan_id = ? AND state = 'awaiting_user'
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(setupPlanId);
    if (existingRow) {
      const existing = requestFromRow(existingRow as Record<string, unknown>);
      options.onRequestChanged?.(existing);
      return {
        request: existing,
        requirements: listRequirements(setupPlanId),
        ...(requestedCancelDigest
          ? {
              cancelHandleAccepted:
                plan.requestSurface === "human_cli" &&
                String((existingRow as Record<string, unknown>).cancel_handle_digest ?? "") ===
                  requestedCancelDigest,
            }
          : {}),
      };
    }
    const definition = options.catalog.getDefinition(plan.definitionId);
    if (!definition || definition.version !== plan.definitionVersion) {
      throw new Error("The setup plan's integration definition revision is unavailable.");
    }
    const profiles = plan.authorizationProfileIds.map((profileId) => {
      const profile = definition.authorizationProfiles.find(
        (candidate) => candidate.id === profileId,
      );
      if (!profile) throw new Error(`Unknown authorization profile in setup plan: ${profileId}`);
      return profile;
    });
    if (profiles.some((profile) => profile.risk === "broad_high_risk")) {
      throw new Error("Broad high-risk authorization requires a separately reviewed setup plan.");
    }
    const timestamp = options.now();
    const expiresAt = new Date(Date.parse(timestamp) + requestTtlMs).toISOString();
    const requestId = randomUUID();
    const requirementIds = profiles.map((profile) =>
      stableId(`authorization-requirement:${plan.id}:${profile.id}`),
    );
    options.db.exec("BEGIN IMMEDIATE");
    try {
      const insertRequirement = options.db.prepare(
        `INSERT OR IGNORE INTO integration_authorization_requirements (
          id, setup_plan_id, authorization_profile_id, method, risk,
          fields_json, scopes_json, host_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      profiles.forEach((profile, index) => {
        insertRequirement.run(
          requirementIds[index],
          plan.id,
          profile.id,
          profile.method,
          profile.risk,
          JSON.stringify(profile.fields),
          JSON.stringify(profile.scopes),
          plan.hostId,
          timestamp,
        );
      });
      options.db
        .prepare(
          `INSERT INTO integration_authorization_requests (
            id, setup_plan_id, requirement_ids_json, request_surface,
            state, expires_at, created_at, updated_at, cancelled_at, cancel_handle_digest
          ) VALUES (?, ?, ?, ?, 'awaiting_user', ?, ?, ?, NULL, ?)`,
        )
        .run(
          requestId,
          plan.id,
          JSON.stringify(requirementIds),
          plan.requestSurface,
          expiresAt,
          timestamp,
          timestamp,
          plan.requestSurface === "human_cli" ? requestedCancelDigest : undefined,
        );
      options.db.exec("COMMIT");
    } catch (error) {
      options.db.exec("ROLLBACK");
      throw error;
    }
    const response = {
      request: getRequest(requestId)!,
      requirements: listRequirements(setupPlanId),
      ...(requestedCancelDigest
        ? { cancelHandleAccepted: plan.requestSurface === "human_cli" }
        : {}),
    };
    options.onRequestChanged?.(response.request);
    return response;
  };

  const cancelRequest = (id: string, cancelHandle: string) => {
    options.assertLocalWritable("Cancel integration authorization");
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(cancelHandle)) {
      throw new Error("Authorization request cannot be cancelled with this handle.");
    }
    refreshExpired();
    const row = options.db
      .prepare(
        `SELECT state, request_surface, cancel_handle_digest
         FROM integration_authorization_requests WHERE id = ?`,
      )
      .get(id) as Record<string, unknown> | undefined;
    const actualDigest = createHash("sha256").update(cancelHandle).digest("hex");
    const expectedDigest = String(row?.cancel_handle_digest ?? "");
    if (
      row?.state !== "awaiting_user" ||
      row.request_surface !== "human_cli" ||
      !safeDigestEqual(actualDigest, expectedDigest)
    ) {
      throw new Error("Authorization request cannot be cancelled with this handle.");
    }
    const timestamp = options.now();
    const result = options.db
      .prepare(
        `UPDATE integration_authorization_requests
         SET state = 'cancelled', cancelled_at = ?, updated_at = ?
         WHERE id = ? AND state = 'awaiting_user' AND cancel_handle_digest = ?`,
      )
      .run(timestamp, timestamp, id, actualDigest) as { changes?: number };
    if (Number(result.changes ?? 0) !== 1) {
      throw new Error("Authorization request cannot be cancelled with this handle.");
    }
    const request = getRequestWithoutRefresh(id)!;
    options.onRequestChanged?.(request);
    return request;
  };

  const notifyRequestChanged = (id: string) => {
    const request = getRequestWithoutRefresh(id);
    if (request) options.onRequestChanged?.(request);
  };

  return {
    listRequests,
    getRequest,
    listRequirements,
    createRequest,
    cancelRequest,
    refreshExpired,
    notifyRequestChanged,
  };
}

function validateCancelHandleDigest(value: string | undefined) {
  if (value === undefined) return undefined;
  if (!/^[a-f0-9]{64}$/.test(value)) throw new Error("Cancellation handle digest is invalid.");
  return value;
}

function safeDigestEqual(actual: string, expected: string) {
  if (!/^[a-f0-9]{64}$/.test(expected)) return false;
  return timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}

function requirementFromRow(
  row: Record<string, unknown>,
): IntegrationAuthorizationRequirementRecord {
  return {
    id: String(row.id),
    setupPlanId: String(row.setup_plan_id),
    authorizationProfileId: String(row.authorization_profile_id),
    method: String(row.method) as IntegrationAuthorizationRequirementRecord["method"],
    risk: String(row.risk) as IntegrationAuthorizationRequirementRecord["risk"],
    fields: JSON.parse(String(row.fields_json)),
    scopes: JSON.parse(String(row.scopes_json)),
    hostId: String(row.host_id),
    createdAt: String(row.created_at),
  };
}

function requestFromRow(row: Record<string, unknown>): IntegrationAuthorizationRequestRecord {
  return {
    id: String(row.id),
    setupPlanId: String(row.setup_plan_id),
    requirementIds: JSON.parse(String(row.requirement_ids_json)),
    requestSurface: String(
      row.request_surface,
    ) as IntegrationAuthorizationRequestRecord["requestSurface"],
    state: String(row.state) as IntegrationAuthorizationRequestRecord["state"],
    expiresAt: String(row.expires_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    cancelledAt: row.cancelled_at ? String(row.cancelled_at) : undefined,
  };
}
