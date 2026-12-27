import { Database } from "bun:sqlite";
import type { AdmitVerifiedHeraldGitHubIssueOpenedInput } from "@agent-canvas/shared";
import { createWorkflowHeraldAdmissionStore } from "./herald-trigger-admission";

const NOW = "2026-09-15T10:00:00.000Z";
const databasePath = Bun.argv[2];
const encodedInput = Bun.argv[3];
if (!databasePath || !encodedInput) {
  throw new Error("expected database path and encoded admission input");
}

const parsed = JSON.parse(Buffer.from(encodedInput, "base64url").toString("utf8")) as Omit<
  AdmitVerifiedHeraldGitHubIssueOpenedInput,
  "rawBody" | "assertion"
> & {
  rawBody: number[];
  assertion: Omit<AdmitVerifiedHeraldGitHubIssueOpenedInput["assertion"], "raw"> & {
    raw: number[];
  };
};
const input: AdmitVerifiedHeraldGitHubIssueOpenedInput = {
  ...parsed,
  rawBody: Uint8Array.from(parsed.rawBody),
  assertion: { ...parsed.assertion, raw: Uint8Array.from(parsed.assertion.raw) },
};

const db = new Database(databasePath);
db.exec("PRAGMA busy_timeout = 5000");
try {
  const result = createWorkflowHeraldAdmissionStore({
    db,
    now: () => NOW,
  }).admitVerifiedGitHubIssueOpened(input, {
    receiptHandle: "receipt-1",
    leaseExpiresAtMs: Date.parse("2026-09-15T10:05:00.000Z"),
    deliverCount: 1,
  });
  process.stdout.write(JSON.stringify({ outcome: result.outcome }));
} finally {
  db.close();
}
