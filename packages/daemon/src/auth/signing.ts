import { createHash, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";

export function pairingProofPayload(token: string, proofHostId: string, publicKey: string) {
  return `agent-canvas-pairing-v1\n${token}\n${proofHostId}\n${publicKey}`;
}

export function signPayload(privateKey: string, payload: string) {
  return cryptoSign(null, Buffer.from(payload), privateKey).toString("base64");
}

export function verifyPayload(publicKey: string, payload: string, signature: string) {
  try {
    return cryptoVerify(null, Buffer.from(payload), publicKey, Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}

export function signPairingProof(
  privateKey: string,
  token: string,
  proofHostId: string,
  publicKey: string,
) {
  return signPayload(privateKey, pairingProofPayload(token, proofHostId, publicKey));
}

export function verifyPairingProof(
  token: string,
  proofHostId: string,
  publicKey: string,
  proof: string,
) {
  return verifyPayload(publicKey, pairingProofPayload(token, proofHostId, publicKey), proof);
}

export function requestSignaturePayload(
  method: string,
  pathAndSearch: string,
  timestamp: string,
  nonce: string,
  body: string | Uint8Array,
  memberId?: string,
) {
  const bodyHash = createHash("sha256").update(body).digest("hex");
  if (memberId)
    return `agent-canvas-request-v2\n${method.toUpperCase()}\n${pathAndSearch}\n${timestamp}\n${nonce}\n${bodyHash}\n${memberId}`;
  return `agent-canvas-request-v1\n${method.toUpperCase()}\n${pathAndSearch}\n${timestamp}\n${nonce}\n${bodyHash}`;
}
