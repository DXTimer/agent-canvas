import type { CreatePairingTokenResponse } from "@agent-canvas/shared";
import { httpError } from "../http";

type PairingTokenStatement = {
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type PairingTokenDatabase = {
  prepare(sql: string): PairingTokenStatement;
};

export function createPairingToken({
  db,
  token,
  createdAt,
  expiresAt,
}: {
  db: PairingTokenDatabase;
  token: string;
  createdAt: string;
  expiresAt: string;
}): CreatePairingTokenResponse {
  db.prepare(
    `
    INSERT INTO pairing_tokens (token, expires_at, created_at, used_at)
    VALUES (?, ?, ?, NULL)
  `,
  ).run(token, expiresAt, createdAt);
  return { token, expiresAt };
}

export function validatePairingToken(db: PairingTokenDatabase, token: string) {
  const row = db.prepare("SELECT * FROM pairing_tokens WHERE token = ?").get(token) as
    | Record<string, unknown>
    | undefined;
  if (!row || row.used_at) throw httpError(401, "Invalid pairing token.");
  if (Date.parse(String(row.expires_at)) < Date.now()) {
    throw httpError(401, "Pairing token expired.");
  }
}

export function consumePairingToken(db: PairingTokenDatabase, token: string, usedAt: string) {
  db.prepare("UPDATE pairing_tokens SET used_at = ? WHERE token = ?").run(usedAt, token);
}
