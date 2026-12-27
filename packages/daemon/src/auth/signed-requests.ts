import { requestSignaturePayload, signPayload } from "./signing";
import { forwardedMemberId } from "../deployment/actor";

type SignedRequestHeaderOptions = {
  targetUrl: string;
  init?: RequestInit;
  hostId: string;
  privateKey: string;
  timestamp: string;
  nonce: string;
};

export function signedRequestHeaders({
  targetUrl,
  init = {},
  hostId,
  privateKey,
  timestamp,
  nonce,
}: SignedRequestHeaderOptions) {
  const parsed = new URL(targetUrl);
  const method = init.method ?? "GET";
  const body =
    typeof init.body === "string" || init.body instanceof Uint8Array
      ? init.body
      : init.body instanceof ArrayBuffer
        ? new Uint8Array(init.body)
        : "";
  const memberId = forwardedMemberId();
  const payload = requestSignaturePayload(
    method,
    `${parsed.pathname}${parsed.search}`,
    timestamp,
    nonce,
    body,
    memberId,
  );
  const headers = new Headers(init.headers);
  headers.delete("x-agent-canvas-member-id");
  if (memberId) headers.set("x-agent-canvas-member-id", memberId);
  headers.set("x-agent-canvas-host-id", hostId);
  headers.set("x-agent-canvas-timestamp", timestamp);
  headers.set("x-agent-canvas-nonce", nonce);
  headers.set("x-agent-canvas-signature", signPayload(privateKey, payload));
  return headers;
}
