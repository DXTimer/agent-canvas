import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClaudeSessionDiscoverySnapshot } from "../../../../shared/src/session-discovery";
import {
  claudeDiscoveryAdoptionAvailability,
  validateClaudeDiscoveryAdoption,
} from "./claude-discovery-adoption";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function fixture() {
  const cwd = await mkdtemp(join(tmpdir(), "claude-adoption-"));
  directories.push(cwd);
  const now = Date.now();
  const at = new Date(now).toISOString();
  const snapshot: ClaudeSessionDiscoverySnapshot = {
    hostId: "local",
    observedAt: at,
    sources: [{ configDir: "/tmp/claude-profile", source: "claude-agents", lastSuccessAt: at }],
    sessions: [
      {
        id: "discovery-id",
        hostId: "local",
        providerKind: "claude-code",
        configDir: "/tmp/claude-profile",
        nativeSessionId: "8bd12549-c280-4606-8680-e75a7dc7fa0d",
        backgroundId: "8bd12549",
        name: "Existing work",
        cwd,
        kind: "background",
        state: "blocked",
        processVerified: false,
        agentsObservedAt: at,
        stale: false,
      },
    ],
  };
  return { snapshot, now, row: snapshot.sessions[0]! };
}

test("adoption retains native identity and original workspace for supported background attachment", async () => {
  const f = await fixture();
  expect(await validateClaudeDiscoveryAdoption(f.snapshot, f.row.id, f.now)).toMatchObject({
    nativeSessionId: f.row.nativeSessionId,
    backgroundId: f.row.backgroundId,
    configDir: f.row.configDir,
    cwd: f.row.cwd,
    title: "Existing work",
  });
});

test("adoption refuses live interactive sessions instead of starting a second writer", async () => {
  const f = await fixture();
  f.row.kind = "interactive";
  expect(claudeDiscoveryAdoptionAvailability(f.row, f.snapshot.sources[0], f.now).reason).toContain(
    "original terminal",
  );
  await expect(validateClaudeDiscoveryAdoption(f.snapshot, f.row.id, f.now)).rejects.toThrow(
    "original terminal",
  );
});

test("adoption refuses stale, missing, ambiguous and already-managed provider targets", async () => {
  const f = await fixture();
  await expect(validateClaudeDiscoveryAdoption(f.snapshot, "missing", f.now)).rejects.toThrow();
  await expect(
    validateClaudeDiscoveryAdoption(f.snapshot, f.row.id, f.now + 76_000),
  ).rejects.toThrow("Refresh");
  const original = { ...f.row };
  for (const invalid of [
    { backgroundId: "--invalid" },
    { nativeSessionId: undefined },
    { cwd: "relative" },
    { configDir: "relative" },
    { stale: true },
    { managedSessionId: "already-in-canvas" },
    { cwd: join(f.row.cwd!, "missing") },
  ]) {
    Object.assign(f.row, original, invalid);
    await expect(validateClaudeDiscoveryAdoption(f.snapshot, f.row.id, f.now)).rejects.toThrow();
  }
});
