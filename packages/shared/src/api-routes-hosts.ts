/**
 * Route table for the `hosts` subsystem (Issue #9 item 5(a) rollout). Covers
 * every endpoint `daemon/src/hosts/http-routes.ts` handles today — identity,
 * pairing, host registry CRUD, and per-host test/retry/pair/bootstrap/update/
 * restart actions.
 *
 * `/api/pairing/token`, `/api/pairing/complete`, `/api/identity`, and
 * `/api/host` have NO control-side client wrapper (per this batch's
 * cautions) — they are included here for parity completeness only; there is
 * no client call site to convert.
 *
 * `/api/hosts/:hostId/test` and `/api/hosts/:hostId/retry` were one combined
 * regex (`(test|retry)`) in the pre-migration handler; they are two separate
 * table entries here, matched in the same order (test, then retry) the
 * original branch checked, same as the split scheduled-backup actions in
 * `api-routes-backup.ts`.
 */

import { defineRoute } from "./api-routes";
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
} from "./index";

export const HOST_ROUTES = {
  identity: defineRoute<void, void, void, DaemonIdentityResponse>("GET", "/api/identity"),
  upsertHost: defineRoute<void, void, void, HostRecord>("GET", "/api/host"),
  createPairingToken: defineRoute<void, void, void, CreatePairingTokenResponse>(
    "POST",
    "/api/pairing/token",
  ),
  completePairing: defineRoute<void, void, CompletePairingRequest, CompletePairingResponse>(
    "POST",
    "/api/pairing/complete",
  ),
  listHosts: defineRoute<void, void, void, HostRecord[]>("GET", "/api/hosts"),
  restartLocalDaemon: defineRoute<void, void, void, { accepted: true; hostId: string }>(
    "POST",
    "/api/host/restart-daemon",
  ),
  testHostAddress: defineRoute<void, void, RegisterHostRequest, TestConnectionResponse>(
    "POST",
    "/api/hosts/test",
  ),
  registerHost: defineRoute<void, void, RegisterHostRequest, RegisterHostResponse>(
    "POST",
    "/api/hosts",
  ),
  testHostConnection: defineRoute<
    { hostId: string },
    void,
    BootstrapHostRequest,
    TestConnectionResponse
  >("POST", "/api/hosts/:hostId/test"),
  retryHost: defineRoute<{ hostId: string }, void, void, TestConnectionResponse>(
    "POST",
    "/api/hosts/:hostId/retry",
  ),
  pairWithHost: defineRoute<{ hostId: string }, void, PairHostRequest, { host: HostRecord }>(
    "POST",
    "/api/hosts/:hostId/pair",
  ),
  bootstrapHost: defineRoute<{ hostId: string }, void, BootstrapHostRequest, BootstrapHostResponse>(
    "POST",
    "/api/hosts/:hostId/bootstrap",
  ),
  updateHostDaemon: defineRoute<
    { hostId: string },
    void,
    UpdateHostDaemonRequest,
    UpdateHostDaemonResponse
  >("POST", "/api/hosts/:hostId/update"),
  restartHostDaemon: defineRoute<
    { hostId: string },
    void,
    void,
    { accepted: true; hostId: string }
  >("POST", "/api/hosts/:hostId/restart-daemon"),
  updateHost: defineRoute<{ hostId: string }, void, UpdateHostRequest, UpdateHostResponse>(
    "PATCH",
    "/api/hosts/:hostId",
  ),
  removeHost: defineRoute<{ hostId: string }, void, void, { ok: boolean; deletedHostId: string }>(
    "DELETE",
    "/api/hosts/:hostId",
  ),
} as const;
