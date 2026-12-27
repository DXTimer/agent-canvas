import type { IncomingMessage } from "node:http";
import { randomUUID } from "node:crypto";
import type {
  CompletePairingRequest,
  CompletePairingResponse,
  CreatePairingTokenResponse,
  DaemonIdentityResponse,
  HostRecord,
  HostTrustSettings,
  RegisterHostRequest,
  RegisterHostResponse,
} from "@agent-canvas/shared";
import { signPairingProof, verifyPairingProof } from "../auth/signing";
import { normalizeTrustSettings } from "../auth/trust";
import { fetchJson } from "../http-client";
import { httpError } from "../http";
import { normalizeDaemonAddress, peerReachableDaemonAddress } from "./address";
import { hostForPairing } from "./pairing-records";
import {
  consumePairingToken,
  createPairingToken,
  validatePairingToken,
  type PairingTokenDatabase,
} from "./pairing-tokens";
import { hostForRegistration } from "./registration-records";
import { remoteHostRecord } from "./remote-discovery";

type DaemonIdentity = {
  publicKey: string;
  privateKey: string;
};

export function createHostPairingActions({
  db,
  hostId,
  daemonIdentity,
  upsertHost,
  persistHost,
  persistTrustRecord,
  now,
}: {
  db: PairingTokenDatabase;
  hostId: string;
  daemonIdentity: DaemonIdentity;
  upsertHost: () => HostRecord;
  persistHost: (host: HostRecord) => void;
  persistTrustRecord: (hostIdToTrust: string, settings: HostTrustSettings) => void;
  now: () => string;
}) {
  const signProof = (token: string, proofHostId = hostId, publicKey = daemonIdentity.publicKey) =>
    signPairingProof(daemonIdentity.privateKey, token, proofHostId, publicKey);

  const createToken = (ttlMs = 5 * 60_000): CreatePairingTokenResponse => {
    const timestamp = now();
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    const token = randomUUID().replace(/-/g, "").slice(0, 12);
    return createPairingToken({ db, token, createdAt: timestamp, expiresAt });
  };

  const validateToken = (token: string) => {
    validatePairingToken(db, token);
  };

  const consumeToken = (token: string) => {
    consumePairingToken(db, token, now());
  };

  const identityResponse = (): DaemonIdentityResponse => ({
    host: upsertHost(),
    publicKey: daemonIdentity.publicKey,
  });

  const completePairing = (
    request: CompletePairingRequest,
    incomingRequest: IncomingMessage,
  ): CompletePairingResponse => {
    validateToken(request.token);
    if (!verifyPairingProof(request.token, request.host.id, request.publicKey, request.proof)) {
      throw httpError(401, "Invalid pairing proof.");
    }
    consumeToken(request.token);
    const address = peerReachableDaemonAddress(request.host.address, incomingRequest);
    const trust = normalizeTrustSettings(request.publicKey, request.trust);
    persistTrustRecord(request.host.id, trust);
    const pairedHost = hostForPairing(request.host, address, trust);
    persistHost(pairedHost);
    return {
      host: upsertHost(),
      publicKey: daemonIdentity.publicKey,
      proof: signProof(request.token),
      trust: normalizeTrustSettings(daemonIdentity.publicKey),
    };
  };

  const pairWithHost = async (
    address: string,
    token: string,
    trustOverrides?: Partial<HostTrustSettings>,
  ): Promise<HostRecord> => {
    const base = normalizeDaemonAddress(address);
    const localHost = upsertHost();
    const response = await fetchJson<CompletePairingResponse>(
      `${base}/api/pairing/complete`,
      10_000,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token,
          host: localHost,
          publicKey: daemonIdentity.publicKey,
          proof: signProof(token, localHost.id, daemonIdentity.publicKey),
          trust: trustOverrides,
        } satisfies CompletePairingRequest),
      },
    );
    if (!verifyPairingProof(token, response.host.id, response.publicKey, response.proof)) {
      throw httpError(401, "Remote daemon returned an invalid pairing proof.");
    }
    const remoteTrust = normalizeTrustSettings(
      response.publicKey,
      trustOverrides ?? response.trust,
    );
    persistTrustRecord(response.host.id, remoteTrust);
    const pairedHost = hostForPairing(response.host, base, remoteTrust);
    persistHost(pairedHost);
    return pairedHost;
  };

  const registerHost = async (request: RegisterHostRequest): Promise<RegisterHostResponse> => {
    const address = normalizeDaemonAddress(request.address);
    if (request.pairingToken) {
      return { host: await pairWithHost(address, request.pairingToken, request.trust) };
    }
    const remote = await remoteHostRecord(address);
    const timestamp = now();
    const trust = normalizeTrustSettings(
      remote?.pairing?.publicKey ?? daemonIdentity.publicKey,
      request.trust,
      timestamp,
    );
    const host = hostForRegistration({
      remote,
      address,
      requestedAddress: request.address,
      timestamp,
      trust,
    });
    persistHost(host);
    return { host };
  };

  return {
    signProof,
    createToken,
    validateToken,
    consumeToken,
    identityResponse,
    completePairing,
    pairWithHost,
    registerHost,
  };
}
