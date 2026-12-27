/** Real application project isolation. Reads only; temporary identity cleaned. */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  InfisicalError,
  InfisicalHostRuntime,
} from "../packages/daemon/src/secrets/infisical-host-runtime";
import { InfisicalManagement } from "../packages/daemon/src/secrets/infisical-management";
import { loadProjectEnvironments } from "../packages/daemon/src/secrets/project-environments";

async function main() {
  if (!process.argv.includes("--live") || !process.argv[2] || process.argv[2].startsWith("--"))
    throw new Error("Supply the application root and --live; no application values are written.");
  const spec = await loadProjectEnvironments(resolve(process.argv[2]));
  const development = Object.values(spec.environments.development.targets.backend.secrets)[0];
  const production = Object.values(spec.environments.production.targets.backend.secrets)[0];
  assert.notEqual(development.projectId, production.projectId);
  const operator = new InfisicalHostRuntime();
  const management = new InfisicalManagement(operator);
  const directory = await mkdtemp(join(tmpdir(), "ac-project-access-"));
  const runtime = new InfisicalHostRuntime(directory);
  let identityId: string | undefined;
  try {
    const identity = await management.createHostIdentity(
      await management.organizationId(),
      "Agent Canvas temporary project-isolation acceptance",
    );
    identityId = identity.identityId;
    await runtime.configure("default", {
      siteUrl: (await operator.connection("default", true)).siteUrl,
      ...identity,
      productionProjectIds: [production.projectId],
    });
    await management.addProjectMembership(identityId, development.projectId, "viewer");
    const expected = await operator.read(development, true);
    assert.equal(
      (await runtime.read(development, true)) === expected,
      true,
      "Development Viewer read mismatch.",
    );
    console.log(
      JSON.stringify({
        check: "actual-application-development-viewer-read",
        projectId: development.projectId,
        passed: true,
      }),
    );
    await assert.rejects(
      () => runtime.read(production, true),
      (error) => error instanceof InfisicalError && [401, 403].includes(error.status),
    );
    console.log(
      JSON.stringify({
        check: "actual-application-production-denied-for-development-only-identity",
        projectId: production.projectId,
        passed: true,
        physicalHost: "same-host-isolated-identity",
      }),
    );
  } finally {
    if (identityId) await management.deleteIdentity(identityId);
    await rm(directory, { recursive: true });
    console.log(
      JSON.stringify({ check: "temporary-identity-and-private-state-cleaned", passed: true }),
    );
  }
}
main().catch((error) => {
  console.error(
    error instanceof SyntaxError
      ? "Invalid acceptance metadata."
      : error instanceof Error
        ? error.message
        : "Project isolation acceptance failed.",
  );
  process.exitCode = 1;
});
