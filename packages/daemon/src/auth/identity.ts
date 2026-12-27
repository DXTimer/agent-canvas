import { generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { identityPath } from "../config";

type DaemonIdentity = {
  publicKey: string;
  privateKey: string;
};

export function loadDaemonIdentity(): DaemonIdentity {
  if (existsSync(identityPath)) {
    const parsed = JSON.parse(readFileSync(identityPath, "utf8")) as Partial<DaemonIdentity>;
    if (parsed.publicKey && parsed.privateKey) {
      return { publicKey: parsed.publicKey, privateKey: parsed.privateKey };
    }
  }
  const keyPair = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const identity = { publicKey: keyPair.publicKey, privateKey: keyPair.privateKey };
  writeFileSync(identityPath, `${JSON.stringify(identity, null, 2)}\n`, { mode: 0o600 });
  return identity;
}
