import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  BootstrapHostRequest,
  BootstrapHostResponse,
  CompletePairingRequest,
  CompletePairingResponse,
  CreatePairingTokenResponse,
  DaemonIdentityResponse,
  HostRecord,
  PairHostRequest,
  RegisterHostRequest,
  RegisterHostResponse,
  TestConnectionResponse,
  UpdateHostDaemonRequest,
  UpdateHostDaemonResponse,
  UpdateHostRequest,
  UpdateHostResponse,
} from "@agent-canvas/shared";
import { matchApiRoute } from "@agent-canvas/shared/api-routes";
import { HOST_ROUTES } from "@agent-canvas/shared/api-routes";
import { httpError, readBody, readValidatedJson, sendJson } from "../http";
import {
  bootstrapHostRequestSchema,
  completePairingRequestSchema,
  pairHostRequestSchema,
  registerHostRequestSchema,
  updateHostDaemonRequestSchema,
  updateHostRequestSchema,
} from "@agent-canvas/shared/schemas/host";

type HostHttpRouteActions = {
  localHostId: string;
  identityResponse: () => DaemonIdentityResponse;
  upsertHost: () => HostRecord;
  createPairingToken: () => CreatePairingTokenResponse;
  completePairing: (
    request: CompletePairingRequest,
    incomingRequest: IncomingMessage,
  ) => CompletePairingResponse;
  listHosts: () => HostRecord[];
  testHostAddress: (address: string) => Promise<TestConnectionResponse>;
  testSshConnection: (
    request: BootstrapHostRequest,
    address: string,
  ) => TestConnectionResponse | Promise<TestConnectionResponse>;
  registerHost: (request: RegisterHostRequest) => Promise<RegisterHostResponse>;
  retryHost: (host: HostRecord) => Promise<TestConnectionResponse>;
  pairWithHost: (
    address: string,
    token: string,
    trustOverrides?: PairHostRequest["trust"],
  ) => Promise<HostRecord>;
  bootstrapHost: (hostId: string, request: BootstrapHostRequest) => Promise<BootstrapHostResponse>;
  updateHostDaemon: (
    hostId: string,
    request: UpdateHostDaemonRequest,
  ) => Promise<UpdateHostDaemonResponse>;
  restartLocalDaemon: () => { accepted: true; hostId: string };
  restartHostDaemon: (hostId: string) => Promise<{ accepted: true; hostId: string }>;
  updateHost: (hostId: string, request: UpdateHostRequest) => UpdateHostResponse;
  removeHost: (hostId: string) => { ok: boolean; deletedHostId: string };
};

export async function handleHostHttpRoute({
  request,
  response,
  url,
  actions,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actions: HostHttpRouteActions;
}) {
  const method = request.method ?? "";

  if (matchApiRoute(HOST_ROUTES.identity, method, url.pathname)) {
    sendJson(response, actions.identityResponse());
    return true;
  }

  if (matchApiRoute(HOST_ROUTES.upsertHost, method, url.pathname)) {
    sendJson(response, actions.upsertHost());
    return true;
  }

  if (matchApiRoute(HOST_ROUTES.createPairingToken, method, url.pathname)) {
    sendJson(response, actions.createPairingToken(), 201);
    return true;
  }

  if (matchApiRoute(HOST_ROUTES.completePairing, method, url.pathname)) {
    const body = await readValidatedJson(request, completePairingRequestSchema);
    sendJson(response, actions.completePairing(body, request), 201);
    return true;
  }

  if (matchApiRoute(HOST_ROUTES.listHosts, method, url.pathname)) {
    sendJson(response, actions.listHosts());
    return true;
  }

  if (matchApiRoute(HOST_ROUTES.restartLocalDaemon, method, url.pathname)) {
    sendJson(response, actions.restartLocalDaemon(), 202);
    return true;
  }

  if (matchApiRoute(HOST_ROUTES.testHostAddress, method, url.pathname)) {
    const body = await readValidatedJson(request, registerHostRequestSchema);
    sendJson(response, await actions.testHostAddress(body.address));
    return true;
  }

  if (matchApiRoute(HOST_ROUTES.registerHost, method, url.pathname)) {
    const body = await readValidatedJson(request, registerHostRequestSchema);
    sendJson(response, await actions.registerHost(body), 201);
    return true;
  }

  const hostTestParams = matchApiRoute(HOST_ROUTES.testHostConnection, method, url.pathname);
  const hostRetryParams = matchApiRoute(HOST_ROUTES.retryHost, method, url.pathname);
  const hostTestOrRetryId = hostTestParams?.hostId ?? hostRetryParams?.hostId;
  if (hostTestOrRetryId) {
    const hostId = hostTestOrRetryId;
    const host = actions.listHosts().find((candidate) => candidate.id === hostId);
    if (!host) throw httpError(404, `Unknown host: ${hostId}`);
    if (hostTestParams) {
      const bodyText = await readBody(request);
      if (bodyText.trim()) {
        const body = await readValidatedJson(request, bootstrapHostRequestSchema);
        sendJson(response, await actions.testSshConnection(body, body.address || host.address));
      } else {
        sendJson(response, await actions.testHostAddress(host.address));
      }
      return true;
    }
    sendJson(response, await actions.retryHost(host));
    return true;
  }

  const hostPairParams = matchApiRoute(HOST_ROUTES.pairWithHost, method, url.pathname);
  if (hostPairParams) {
    const host = actions.listHosts().find((candidate) => candidate.id === hostPairParams.hostId);
    if (!host) throw httpError(404, `Unknown host: ${hostPairParams.hostId}`);
    if (host.id === actions.localHostId || host.reachableVia === "local") {
      throw httpError(400, "The local host is already trusted by this controller.");
    }
    const body = await readValidatedJson(request, pairHostRequestSchema);
    sendJson(response, { host: await actions.pairWithHost(host.address, body.token, body.trust) });
    return true;
  }

  const hostBootstrapParams = matchApiRoute(HOST_ROUTES.bootstrapHost, method, url.pathname);
  if (hostBootstrapParams) {
    const body = await readValidatedJson(request, bootstrapHostRequestSchema);
    sendJson(response, await actions.bootstrapHost(hostBootstrapParams.hostId, body), 201);
    return true;
  }

  const hostUpdateParams = matchApiRoute(HOST_ROUTES.updateHostDaemon, method, url.pathname);
  if (hostUpdateParams) {
    const body = await readValidatedJson(request, updateHostDaemonRequestSchema);
    sendJson(response, await actions.updateHostDaemon(hostUpdateParams.hostId, body));
    return true;
  }

  const hostRestartParams = matchApiRoute(HOST_ROUTES.restartHostDaemon, method, url.pathname);
  if (hostRestartParams) {
    sendJson(response, await actions.restartHostDaemon(hostRestartParams.hostId), 202);
    return true;
  }

  const hostUpdateOneParams = matchApiRoute(HOST_ROUTES.updateHost, method, url.pathname);
  if (hostUpdateOneParams) {
    const body = await readValidatedJson(request, updateHostRequestSchema);
    sendJson(response, actions.updateHost(hostUpdateOneParams.hostId, body));
    return true;
  }

  const hostRemoveParams = matchApiRoute(HOST_ROUTES.removeHost, method, url.pathname);
  if (hostRemoveParams) {
    sendJson(response, actions.removeHost(hostRemoveParams.hostId));
    return true;
  }

  return false;
}
