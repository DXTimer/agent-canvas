import { createHash } from "node:crypto";

export function stableId(input: string) {
  return createHash("sha256").update(input).digest("hex").slice(0, 16);
}

export function now() {
  return new Date().toISOString();
}
