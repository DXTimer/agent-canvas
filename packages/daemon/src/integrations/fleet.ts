import type {
  DataConnectionRecord,
  HostRecord,
  IntegrationAuthorizationBindingRecord,
  IntegrationAuthorizationRequestRecord,
  IntegrationAuthorizationRequestResponse,
  IntegrationAuthorizationRequirementRecord,
  IntegrationCatalogResponse,
  LiveContextCapabilityOption,
  IntegrationRouteVerificationResponse,
  IntegrationSetupPlanRecord,
  ProposeIntegrationSetupRequest,
} from "@agent-canvas/shared";
import { hostDaemonAddress } from "../hosts/records";
import type { createIntegrationAuthorizations } from "./authorizations";
import type { createIntegrationCatalog } from "./catalog";
import type { createIntegrationFulfillment } from "./fulfillment";
import type { createIntegrationRouteVerification } from "./route-verification";
import type { createContextCapabilityGrants } from "./capability-grants";

type SignedFetch = <T>(
  host: HostRecord,
  url: string,
  timeoutMs?: number,
  init?: RequestInit,
) => Promise<T>;

export function createFleetIntegrations({
  localHostId,
  catalog,
  authorizations,
  fulfillment,
  routeVerification,
  capabilityGrants,
  listHosts,
  assertHostWritable,
  fetchSignedJson,
  publishRemoteConnection,
}: {
  localHostId: string;
  catalog: ReturnType<typeof createIntegrationCatalog>;
  authorizations: ReturnType<typeof createIntegrationAuthorizations>;
  fulfillment: ReturnType<typeof createIntegrationFulfillment>;
  routeVerification: ReturnType<typeof createIntegrationRouteVerification>;
  capabilityGrants?: ReturnType<typeof createContextCapabilityGrants>;
  listHosts: () => HostRecord[];
  assertHostWritable: (host: HostRecord, action: string) => void;
  fetchSignedJson: SignedFetch;
  publishRemoteConnection?: (connection: DataConnectionRecord) => DataConnectionRecord;
}) {
  const fetchRemoteJson: SignedFetch = async (host, url, timeoutMs, init) => {
    try {
      return await fetchSignedJson(host, url, timeoutMs, init);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/\b404\b|not found/i.test(message)) {
        throw new Error(
          `Host ${host.id} does not support fleet integration orchestration. Update Agent Canvas on that host and retry.`,
          { cause: error },
        );
      }
      throw error;
    }
  };

  const remote = (hostId: string, action: string) => {
    const host = listHosts().find((candidate) => candidate.id === hostId);
    if (!host) throw new Error(`Unknown integration host: ${hostId}`);
    assertHostWritable(host, action);
    return host;
  };

  const target = (hostId?: string) => hostId?.trim() || localHostId;

  const snapshot = (
    hostId?: string,
  ): Promise<IntegrationCatalogResponse> | IntegrationCatalogResponse => {
    const targetHostId = target(hostId);
    if (targetHostId === localHostId) return catalog.snapshot();
    const host = remote(targetHostId, "Inspect remote integrations");
    return fetchRemoteJson<IntegrationCatalogResponse>(
      host,
      `${hostDaemonAddress(host)}/api/integrations`,
    ).then((result) => assertTargetHost(result, targetHostId, "integration catalog"));
  };

  const proposeSetup = (
    request: ProposeIntegrationSetupRequest,
  ): Promise<IntegrationSetupPlanRecord> | IntegrationSetupPlanRecord => {
    const targetHostId = target(request.hostId);
    if (targetHostId === localHostId)
      return catalog.proposeSetup({ ...request, hostId: localHostId });
    const host = remote(targetHostId, "Propose remote integration setup");
    return fetchRemoteJson<IntegrationSetupPlanRecord>(
      host,
      `${hostDaemonAddress(host)}/api/integration-setup-plans`,
      30_000,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...request, hostId: targetHostId }),
      },
    ).then((result) => assertTargetHost(result, targetHostId, "integration setup plan"));
  };

  const listSetupPlans = (hostId?: string) => {
    const targetHostId = target(hostId);
    if (targetHostId === localHostId) return catalog.listSetupPlans();
    const host = remote(targetHostId, "Inspect remote integration setup");
    return fetchRemoteJson<IntegrationSetupPlanRecord[]>(
      host,
      `${hostDaemonAddress(host)}/api/integration-setup-plans`,
    ).then((records) =>
      records.map((record) => assertTargetHost(record, targetHostId, "integration setup plan")),
    );
  };

  const getSetupPlan = (id: string, hostId?: string) => {
    const targetHostId = target(hostId);
    if (targetHostId === localHostId) return catalog.getSetupPlan(id);
    const host = remote(targetHostId, "Inspect remote integration setup");
    return fetchRemoteJson<IntegrationSetupPlanRecord>(
      host,
      `${hostDaemonAddress(host)}/api/integration-setup-plans/${encodeURIComponent(id)}`,
    ).then((result) => assertTargetHost(result, targetHostId, "integration setup plan"));
  };

  const requestAuthorization = (
    setupPlanId: string,
    hostId?: string,
    cancelHandleDigest?: string,
  ) => {
    const targetHostId = target(hostId);
    if (targetHostId === localHostId) {
      return authorizations.createRequest(setupPlanId, { cancelHandleDigest });
    }
    const host = remote(targetHostId, "Request remote integration authorization");
    return fetchRemoteJson<IntegrationAuthorizationRequestResponse>(
      host,
      `${hostDaemonAddress(host)}/api/integration-authorization-requests`,
      30_000,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ setupPlanId, hostId: targetHostId, cancelHandleDigest }),
      },
    ).then((result) => {
      if (result.request.setupPlanId !== setupPlanId) {
        throw new Error("Remote authorization response does not match the requested setup plan.");
      }
      result.requirements.forEach((requirement) =>
        assertTargetHost(requirement, targetHostId, "authorization requirement"),
      );
      return result;
    });
  };

  const cancelAuthorizationRequest = (id: string, cancelHandle: string, hostId?: string) => {
    const targetHostId = target(hostId);
    if (targetHostId === localHostId) return authorizations.cancelRequest(id, cancelHandle);
    const host = remote(targetHostId, "Cancel remote integration authorization");
    return fetchRemoteJson<IntegrationAuthorizationRequestRecord>(
      host,
      `${hostDaemonAddress(host)}/api/integration-authorization-requests/${encodeURIComponent(id)}/cancel`,
      30_000,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cancelHandle, hostId: targetHostId }),
      },
    ).then((request) => {
      if (request.id !== id || request.state !== "cancelled") {
        throw new Error("Remote cancellation response does not match the requested authorization.");
      }
      return request;
    });
  };

  const requestCredentialReplacement = (instanceId: string, hostId?: string) => {
    const targetHostId = target(hostId);
    if (targetHostId === localHostId) {
      return fulfillment.requestCredentialReplacement(instanceId);
    }
    const host = remote(targetHostId, "Replace remote integration credential");
    return fetchRemoteJson<IntegrationAuthorizationRequestResponse>(
      host,
      `${hostDaemonAddress(host)}/api/integration-instances/${encodeURIComponent(instanceId)}/replace-credential`,
      30_000,
      { method: "POST" },
    ).then((result) => {
      result.requirements.forEach((requirement) =>
        assertTargetHost(requirement, targetHostId, "authorization requirement"),
      );
      return result;
    });
  };

  const listAuthorizationRequests = (hostId?: string) => {
    const targetHostId = target(hostId);
    if (targetHostId === localHostId) return authorizations.listRequests();
    const host = remote(targetHostId, "Inspect remote integration authorization");
    return fetchRemoteJson<IntegrationAuthorizationRequestRecord[]>(
      host,
      `${hostDaemonAddress(host)}/api/integration-authorization-requests`,
    );
  };

  const getAuthorizationRequest = (id: string, hostId?: string) => {
    const targetHostId = target(hostId);
    if (targetHostId === localHostId) return authorizations.getRequest(id);
    const host = remote(targetHostId, "Inspect remote integration authorization");
    return fetchRemoteJson<IntegrationAuthorizationRequestRecord>(
      host,
      `${hostDaemonAddress(host)}/api/integration-authorization-requests/${encodeURIComponent(id)}`,
    );
  };

  const listRequirements = (setupPlanId: string | undefined, hostId?: string) => {
    const targetHostId = target(hostId);
    if (targetHostId === localHostId) return authorizations.listRequirements(setupPlanId);
    const host = remote(targetHostId, "Inspect remote integration authorization");
    const query = setupPlanId ? `?setupPlanId=${encodeURIComponent(setupPlanId)}` : "";
    return fetchRemoteJson<IntegrationAuthorizationRequirementRecord[]>(
      host,
      `${hostDaemonAddress(host)}/api/integration-authorization-requirements${query}`,
    ).then((records) =>
      records.map((record) => assertTargetHost(record, targetHostId, "authorization requirement")),
    );
  };

  const listBindings = (instanceId: string | undefined, hostId?: string) => {
    const targetHostId = target(hostId);
    if (targetHostId === localHostId) return fulfillment.listBindings(instanceId);
    const host = remote(targetHostId, "Inspect remote integration bindings");
    const query = instanceId ? `?instanceId=${encodeURIComponent(instanceId)}` : "";
    return fetchRemoteJson<IntegrationAuthorizationBindingRecord[]>(
      host,
      `${hostDaemonAddress(host)}/api/integration-authorization-bindings${query}`,
    ).then((records) =>
      records.map((record) => assertTargetHost(record, targetHostId, "authorization binding")),
    );
  };

  const listEligibleLiveCapabilities = (
    runtimeAdapter: "claude-code" | "codex-cli",
    hostId?: string,
  ) => {
    const targetHostId = target(hostId);
    if (targetHostId === localHostId) {
      return capabilityGrants?.listEligibleForRuntime(runtimeAdapter) ?? [];
    }
    const host = remote(targetHostId, "Inspect remote live capabilities");
    const query = new URLSearchParams({ runtimeAdapter });
    return fetchRemoteJson<LiveContextCapabilityOption[]>(
      host,
      `${hostDaemonAddress(host)}/api/integration-live-capabilities?${query.toString()}`,
    ).then((options) =>
      options.map((option) => assertTargetHost(option, targetHostId, "live capability")),
    );
  };

  const verify = async (instanceId: string, hostId?: string) => {
    const targetHostId = target(hostId);
    if (targetHostId === localHostId) return routeVerification.verify(instanceId);
    const host = remote(targetHostId, "Verify remote integration route");
    const result = await fetchRemoteJson<IntegrationRouteVerificationResponse>(
      host,
      `${hostDaemonAddress(host)}/api/integration-instances/${encodeURIComponent(instanceId)}/verify`,
      60_000,
      { method: "POST" },
    );
    if (result.instanceId !== instanceId) {
      throw new Error("Remote verification response does not match the requested integration.");
    }
    if (publishRemoteConnection) {
      const connection = await fetchRemoteJson<DataConnectionRecord>(
        host,
        `${hostDaemonAddress(host)}/api/data-connections/${encodeURIComponent(instanceId)}`,
      );
      if (connection.id !== instanceId || connection.connectorHostId !== targetHostId) {
        throw new Error("Remote verified connection belongs to an unexpected integration host.");
      }
      publishRemoteConnection(connection);
    }
    return result;
  };

  return {
    snapshot,
    proposeSetup,
    listSetupPlans,
    getSetupPlan,
    requestAuthorization,
    requestCredentialReplacement,
    cancelAuthorizationRequest,
    listAuthorizationRequests,
    getAuthorizationRequest,
    listRequirements,
    listBindings,
    listEligibleLiveCapabilities,
    verify,
  };
}

function assertTargetHost<T extends { hostId: string }>(
  record: T,
  expectedHostId: string,
  kind: string,
): T {
  if (record.hostId !== expectedHostId) {
    throw new Error(`Remote ${kind} belongs to an unexpected host.`);
  }
  return record;
}
