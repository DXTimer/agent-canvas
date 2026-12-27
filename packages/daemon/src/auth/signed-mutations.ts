import type { IncomingMessage } from "node:http";
import { httpError, readBoundedRawBody, REQUEST_BODY_LIMIT_BYTES } from "../http";
import { requestSignaturePayload, verifyPayload } from "./signing";

type SignedMutationTrust = {
  publicKey: string;
};

type TrustLookup = (hostId: string) => SignedMutationTrust | undefined;

const SIGNATURE_WINDOW_MS = 5 * 60_000;
const seenNonces = new Map<string, number>();

export async function verifySignedMutationIfPresent(
  request: IncomingMessage,
  url: URL,
  getTrustRecord: TrustLookup,
) {
  const method = request.method ?? "GET";
  if (!isMutation(method) || isPairingPath(url.pathname)) return;

  await verifySignedRequestIfRequired(request, url, getTrustRecord);
}

/** Authenticate any non-local request, including WebSocket upgrade GETs. */
export async function verifySignedRequestIfRequired(
  request: IncomingMessage,
  url: URL,
  getTrustRecord: TrustLookup,
) {
  const method = request.method ?? "GET";
  if (isPairingPath(url.pathname) || isPublicBootstrapRead(method, url.pathname)) return;
  const signedHostId = String(request.headers["x-agent-canvas-host-id"] ?? "");
  const timestamp = String(request.headers["x-agent-canvas-timestamp"] ?? "");
  const nonce = String(request.headers["x-agent-canvas-nonce"] ?? "");
  const signature = String(request.headers["x-agent-canvas-signature"] ?? "");
  if (!signedHostId && !timestamp && !nonce && !signature) {
    if (isLoopbackRequest(request)) return;
    throw httpError(401, "Non-local requests require a signed request.");
  }
  if (!signedHostId || !timestamp || !nonce || !signature) {
    throw httpError(401, "Incomplete signed request headers.");
  }
  const trust = getTrustRecord(signedHostId);
  if (!trust) throw httpError(401, `Untrusted daemon: ${signedHostId}`);
  const timestampMs = Date.parse(timestamp);
  const currentTime = Date.now();
  if (!Number.isFinite(timestampMs) || Math.abs(currentTime - timestampMs) > SIGNATURE_WINDOW_MS) {
    throw httpError(401, "Signed request timestamp is outside the allowed window.");
  }
  pruneSeenNonces(currentTime);
  const nonceKey = `${signedHostId}:${nonce}`;
  if (seenNonces.has(nonceKey)) throw httpError(401, "Signed request nonce was already used.");
  // HTTP framing guarantees these requests have no body. Consuming Bun's
  // IncomingMessage iterator for an empty GET also closes its request/socket
  // lifecycle before a long-lived SSE response can own disconnection cleanup.
  // A framed GET body still uses exact-byte verification below.
  const bodylessRead =
    (method === "GET" || method === "HEAD") &&
    request.headers["transfer-encoding"] === undefined &&
    (request.headers["content-length"] === undefined || request.headers["content-length"] === "0");
  const body = bodylessRead
    ? Buffer.alloc(0)
    : await readBoundedRawBody(request, REQUEST_BODY_LIMIT_BYTES);
  const payload = requestSignaturePayload(
    method,
    `${url.pathname}${url.search}`,
    timestamp,
    nonce,
    body,
    String(request.headers["x-agent-canvas-member-id"] ?? "") || undefined,
  );
  if (!verifyPayload(trust.publicKey, payload, signature)) {
    throw httpError(401, "Invalid signed request.");
  }
  seenNonces.set(nonceKey, currentTime + SIGNATURE_WINDOW_MS);
}

function isPublicBootstrapRead(method: string, pathname: string) {
  // These two bounded endpoints are needed before a peer has a trust record.
  // Identity exposes only the public pairing key and advertised host metadata.
  return method === "GET" && (pathname === "/health" || pathname === "/api/identity");
}

function isMutation(method: string) {
  return method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
}

function isPairingPath(pathname: string) {
  // Completion carries its own one-time-token + key proof and necessarily comes
  // from the peer being paired. Token creation itself is intentionally NOT
  // exempt: an untrusted tailnet peer must not be able to mint its own token.
  return pathname === "/api/pairing/complete";
}

export function isLoopbackRequest(request: IncomingMessage) {
  const remoteAddress = request.socket.remoteAddress ?? "";
  const normalized = remoteAddress.startsWith("::ffff:")
    ? remoteAddress.slice("::ffff:".length)
    : remoteAddress;
  return normalized === "127.0.0.1" || normalized === "::1";
}

function pruneSeenNonces(currentTime: number) {
  for (const [key, expiresAt] of seenNonces) {
    if (expiresAt <= currentTime) seenNonces.delete(key);
  }
}

export function clearSignedRequestNoncesForTest() {
  seenNonces.clear();
}
