import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import type { ManagedCliInstallationPlan } from "@agent-canvas/shared";
import type { IntegrationRouteInventory } from "@agent-canvas/shared";
import { inspectHomebrewInstaller, inspectManagedPsql } from "./managed-cli";

export class ManagedCliInstallationExecutionError extends Error {
  constructor(readonly rollbackState: "succeeded" | "failed" | "not_attempted") {
    super(`Managed CLI installation failed; rollback ${rollbackState.replace("_", " ")}.`);
    this.name = "ManagedCliInstallationExecutionError";
  }
}

export function proposeManagedCliInstallation(command: string): ManagedCliInstallationPlan {
  if (command !== "psql") throw new Error("No approved installation recipe exists for this CLI.");
  if (process.platform !== "darwin") {
    throw new Error("Managed psql installation currently requires a reviewed macOS recipe.");
  }
  const installerInventory = inspectHomebrewInstaller();
  const proposal = {
    command: "psql",
    manager: "homebrew" as const,
    packageName: "postgresql@17",
    requestedVersion: "17",
    installerInventory,
    installArgs: ["install", "postgresql@17"],
    rollbackArgs: ["uninstall", "postgresql@17"],
    executableCandidates: [
      "/opt/homebrew/opt/postgresql@17/bin/psql",
      "/usr/local/opt/postgresql@17/bin/psql",
    ],
    expectedVersionPattern: "^psql \\(PostgreSQL\\) 17(?:\\.[0-9]+){0,2}(?:\\s.*)?$",
  };
  return { ...proposal, planDigest: installationPlanDigest(proposal) };
}

export function installationPlanDigest(
  plan: Omit<ManagedCliInstallationPlan, "planDigest">,
): string {
  return createHash("sha256").update(JSON.stringify(plan)).digest("hex");
}

export function validateManagedCliInstallationPlan(
  value: ManagedCliInstallationPlan,
): ManagedCliInstallationPlan {
  const expectedCandidates = [
    "/opt/homebrew/opt/postgresql@17/bin/psql",
    "/usr/local/opt/postgresql@17/bin/psql",
  ];
  if (
    value.command !== "psql" ||
    value.manager !== "homebrew" ||
    value.packageName !== "postgresql@17" ||
    value.requestedVersion !== "17" ||
    value.installerInventory.command !== "brew" ||
    !["/opt/homebrew/bin/brew", "/usr/local/bin/brew"].includes(
      value.installerInventory.executablePath,
    ) ||
    !/^[a-f0-9]{64}$/.test(value.installerInventory.sha256) ||
    !value.installerInventory.version ||
    value.installerInventory.version.length > 200 ||
    value.installerInventory.version.includes("\0") ||
    value.installArgs.join("\0") !== "install\0postgresql@17" ||
    value.rollbackArgs.join("\0") !== "uninstall\0postgresql@17" ||
    value.executableCandidates.join("\0") !== expectedCandidates.join("\0") ||
    value.expectedVersionPattern !== "^psql \\(PostgreSQL\\) 17(?:\\.[0-9]+){0,2}(?:\\s.*)?$" ||
    !/^[a-f0-9]{64}$/.test(value.planDigest)
  ) {
    throw new Error("Managed CLI installation plan is invalid.");
  }
  const { planDigest, ...proposal } = value;
  if (installationPlanDigest(proposal) !== planDigest) {
    throw new Error("Managed CLI installation plan digest does not match its contents.");
  }
  return structuredClone(value);
}

export function validateInstalledManagedCli(
  value: IntegrationRouteInventory,
  plan: ManagedCliInstallationPlan,
) {
  const pathAllowed =
    plan.executableCandidates.includes(value.executablePath) ||
    /^\/(?:opt\/homebrew|usr\/local)\/Cellar\/postgresql@17\/[^/]+\/bin\/psql$/.test(
      value.executablePath,
    );
  if (
    value.command !== plan.command ||
    !pathAllowed ||
    !/^[a-f0-9]{64}$/.test(value.sha256) ||
    !new RegExp(plan.expectedVersionPattern).test(value.version)
  ) {
    throw new Error("Installed managed CLI does not match the approved plan.");
  }
  return structuredClone(value);
}

export async function executeManagedCliInstallation(
  input: ManagedCliInstallationPlan,
): Promise<IntegrationRouteInventory> {
  const plan = validateManagedCliInstallationPlan(input);
  const installer = inspectHomebrewInstaller();
  assertInventoryMatches(installer, plan.installerInventory, "installer");
  try {
    inspectManagedPsql(plan.command);
    throw new Error("Managed psql is already installed; create a fresh setup plan.");
  } catch (error) {
    if (error instanceof Error && error.message.includes("already installed")) throw error;
  }
  const packageProbe = spawnSync(
    installer.executablePath,
    ["list", "--versions", plan.packageName],
    {
      env: homebrewEnvironment(),
      encoding: "utf8",
      maxBuffer: 64 * 1024,
      shell: false,
      timeout: 10_000,
    },
  );
  if (packageProbe.error || packageProbe.signal || packageProbe.status === null) {
    throw new Error("Homebrew package preflight could not be verified.");
  }
  if (packageProbe.status === 0 && packageProbe.stdout.trim()) {
    throw new Error(
      "The approved Homebrew package already exists but psql is unavailable; repair PATH without reinstalling.",
    );
  }
  if (packageProbe.status === 0) {
    throw new Error("Homebrew package preflight returned an invalid empty result.");
  }
  if (packageProbe.status !== 1) {
    throw new Error("Homebrew package preflight returned an unexpected result.");
  }
  let attempted = false;
  try {
    attempted = true;
    await runInstaller(installer.executablePath, plan.installArgs, 20 * 60_000);
    const inventory = validateInstalledManagedCli(inspectManagedPsql(plan.command), plan);
    assertInventoryMatches(inspectHomebrewInstaller(), plan.installerInventory, "installer");
    return inventory;
  } catch {
    if (!attempted) throw new ManagedCliInstallationExecutionError("not_attempted");
    try {
      await runInstaller(installer.executablePath, plan.rollbackArgs, 10 * 60_000);
      throw new ManagedCliInstallationExecutionError("succeeded");
    } catch (error) {
      if (error instanceof ManagedCliInstallationExecutionError) throw error;
      throw new ManagedCliInstallationExecutionError("failed");
    }
  }
}

function assertInventoryMatches(
  actual: IntegrationRouteInventory,
  expected: IntegrationRouteInventory,
  label: string,
) {
  if (
    actual.command !== expected.command ||
    actual.executablePath !== expected.executablePath ||
    actual.sha256 !== expected.sha256 ||
    actual.version !== expected.version
  ) {
    throw new Error(`Managed CLI ${label} changed after plan review.`);
  }
}

async function runInstaller(executable: string, args: string[], timeoutMs: number) {
  const child = spawn(executable, args, {
    env: homebrewEnvironment(),
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
  });
  let outputBytes = 0;
  let exceeded = false;
  const count = (chunk: Buffer) => {
    outputBytes += chunk.byteLength;
    if (outputBytes > 1024 * 1024) {
      exceeded = true;
      child.kill("SIGKILL");
    }
  };
  child.stdout.on("data", count);
  child.stderr.on("data", count);
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, timeoutMs);
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  }).finally(() => clearTimeout(timeout));
  if (timedOut) throw new Error("Managed CLI installer timed out.");
  if (exceeded) throw new Error("Managed CLI installer output exceeded its limit.");
  if (code !== 0) throw new Error("Managed CLI installer failed.");
}

function homebrewEnvironment() {
  const environment = Object.fromEntries(
    ["HOME", "LANG", "LC_ALL", "SYSTEMROOT", "TMPDIR"].flatMap((key) => {
      const value = process.env[key];
      return value === undefined ? [] : [[key, value]];
    }),
  ) as Record<string, string>;
  return {
    ...environment,
    PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    HOMEBREW_NO_ANALYTICS: "1",
    HOMEBREW_NO_AUTO_UPDATE: "1",
    HOMEBREW_NO_ENV_HINTS: "1",
  };
}
