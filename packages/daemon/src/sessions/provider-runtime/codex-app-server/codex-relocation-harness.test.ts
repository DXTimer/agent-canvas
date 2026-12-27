import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ProviderInstanceRecord } from "@agent-canvas/shared";
import { codexRelocationHarnessForInstance } from "./codex-relocation-harness";

test("source and target relocation use their selected private homes and local credentials, never daemon fallback", () => {
  const root = mkdtempSync(join(tmpdir(), "canvas-relocation-profiles-"));
  const fallback = join(root, "daemon"),
    source = join(root, "source"),
    target = join(root, "target"),
    shadow = join(root, "target-shadow");
  for (const directory of [fallback, source, target, shadow]) mkdirSync(directory);
  writeFileSync(join(source, "auth.json"), "source-private");
  writeFileSync(join(target, "auth.json"), "target-private");
  writeFileSync(join(shadow, "auth.json"), "shadow-private");
  const instance = (homePath: string): ProviderInstanceRecord => ({
    id: homePath,
    hostId: "host",
    kind: "codex-cli",
    transport: "codex-app-server",
    enabled: true,
    label: "profile",
    config: {
      homePath,
      binPath: process.execPath,
      env: { PROFILE_VALUE: homePath },
      launchArgs: "--config model=selected-profile",
    },
    createdAt: "now",
    updatedAt: "now",
  });
  try {
    const sourceHarness = codexRelocationHarnessForInstance(instance(source), root, {
      CODEX_HOME: fallback,
      DAEMON_API_TOKEN: "must-not-propagate",
    });
    const targetInstance = instance(target);
    targetInstance.config.shadowHomePath = shadow;
    const targetHarness = codexRelocationHarnessForInstance(targetInstance, root, {
      CODEX_HOME: fallback,
      DAEMON_API_TOKEN: "must-not-propagate",
    });
    expect(sourceHarness.codexHome).toBe(realpathSync(source));
    expect(targetHarness.codexHome).toBe(realpathSync(shadow));
    expect(sourceHarness.environment?.CODEX_HOME).toBe(sourceHarness.codexHome);
    expect(targetHarness.environment?.CODEX_HOME).toBe(targetHarness.codexHome);
    expect(sourceHarness.environment?.PROFILE_VALUE).toBe(source);
    expect(targetHarness.environment?.PROFILE_VALUE).toBe(target);
    expect(targetHarness.environment?.DAEMON_API_TOKEN).toBeUndefined();
    expect(targetHarness.appServerArgs).toEqual([
      "app-server",
      "--config",
      "model=selected-profile",
    ]);
    expect(readFileSync(join(source, "auth.json"), "utf8")).toBe("source-private");
    expect(readFileSync(join(shadow, "auth.json"), "utf8")).toBe("shadow-private");
    expect(readFileSync(join(target, "auth.json"), "utf8")).toBe("target-private");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
