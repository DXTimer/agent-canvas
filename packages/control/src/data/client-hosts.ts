import type {
  BootstrapHostRequest,
  PairHostRequest,
  RegisterHostRequest,
  UpdateHostDaemonRequest,
  UpdateHostRequest,
} from "@agent-canvas/shared";
import { HOST_ROUTES } from "@agent-canvas/shared/api-routes";
import { SYSTEM_ROUTES } from "@agent-canvas/shared/api-routes";
import { routeRequest } from "./client-request";

export function registerHost(request: RegisterHostRequest) {
  return routeRequest(HOST_ROUTES.registerHost, { body: request });
}

export function testHost(request: RegisterHostRequest) {
  return routeRequest(HOST_ROUTES.testHostAddress, { body: request });
}

export function retryHost(hostId: string) {
  return routeRequest(HOST_ROUTES.retryHost, { params: { hostId } });
}

export function testHostSetup(hostId: string, request: BootstrapHostRequest) {
  return routeRequest(HOST_ROUTES.testHostConnection, { params: { hostId }, body: request });
}

export function rmuxDiagnostics() {
  return routeRequest(SYSTEM_ROUTES.rmuxDiagnostics, {});
}

export function updateHost(hostId: string, request: UpdateHostRequest) {
  return routeRequest(HOST_ROUTES.updateHost, { params: { hostId }, body: request });
}

export function pairHost(hostId: string, request: PairHostRequest) {
  return routeRequest(HOST_ROUTES.pairWithHost, { params: { hostId }, body: request });
}

export function bootstrapHost(hostId: string, request: BootstrapHostRequest) {
  return routeRequest(HOST_ROUTES.bootstrapHost, { params: { hostId }, body: request });
}

export function updateHostDaemon(hostId: string, request: UpdateHostDaemonRequest) {
  return routeRequest(HOST_ROUTES.updateHostDaemon, { params: { hostId }, body: request });
}

export function restartHostDaemon(hostId: string) {
  return routeRequest(HOST_ROUTES.restartHostDaemon, { params: { hostId } });
}
