/** Explicit real-provider acceptance. Creates only synthetic resources, then deletes them. */
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import {
  InfisicalError,
  InfisicalHostRuntime,
} from "../packages/daemon/src/secrets/infisical-host-runtime";
import { InfisicalManagement } from "../packages/daemon/src/secrets/infisical-management";
import { readPrivateJson } from "../packages/daemon/src/secrets/private-state";

if (!process.argv.includes("--live"))
  throw new Error("Pass --live to run real Infisical acceptance.");
const operator = new InfisicalHostRuntime();
const management = new InfisicalManagement(operator);
const connection = await operator.connection("default", true);
const claims = JSON.parse(
  Buffer.from((await operator.accessToken("default", true)).split(".")[1], "base64url").toString(),
);
assert.equal(typeof claims.orgId, "string");
const directory = await mkdtemp(join(tmpdir(), "agent-canvas-infisical-acceptance-"));
const runtime = new InfisicalHostRuntime(directory);
const projects: string[] = [];
let identityId: string | undefined;
const report = (check: string) => console.log(JSON.stringify({ check, passed: true }));
const denied = async (operation: () => Promise<unknown>) => {
  await assert.rejects(
    operation,
    (error: unknown) => error instanceof InfisicalError && [401, 403, 404].includes(error.status),
  );
};
try {
  const dev = await management.createProject(
    "Agent Canvas acceptance development",
    `ac-accept-dev-${Date.now()}`,
  );
  projects.push(dev.id);
  const prod = await management.createProject(
    "Agent Canvas acceptance production",
    `ac-accept-prod-${Date.now()}`,
  );
  projects.push(prod.id);
  const identity = await management.createHostIdentity(
    claims.orgId,
    "Agent Canvas acceptance host",
  );
  identityId = identity.identityId;
  await runtime.configure("default", { siteUrl: connection.siteUrl, ...identity });
  const ref = {
    connection: "default",
    projectId: dev.id,
    environment: "dev",
    path: "/",
    key: "AC_ACCEPTANCE",
  };
  const value = randomUUID();
  const seed = (projectId: string) =>
    operator.request(
      "default",
      "POST",
      "/api/v4/secrets/AC_ACCEPTANCE",
      {
        projectId,
        environment: "dev",
        secretPath: "/",
        secretValue: value,
        type: "shared",
      },
      { operator: true },
    );
  await seed(dev.id);
  await seed(prod.id);
  await denied(() => runtime.read(ref, true));
  report("organization-no-access-denies-ungranted-project");
  await management.addProjectMembership(identityId, dev.id, "viewer");
  assert.equal(await runtime.read(ref, true), value);
  report("project-viewer-cloud-read");
  await denied(() => runtime.read({ ...ref, projectId: prod.id }, true));
  report("production-project-denied");
  await denied(() => runtime.write(ref, "must-not-write"));
  report("viewer-write-denied");
  assert.equal(await runtime.read(ref), value);
  report("native-proxy-read");
  const tokens = await Promise.all(Array.from({ length: 12 }, () => runtime.accessToken()));
  assert.equal(new Set(tokens).size, 1);
  report("concurrent-token-reuse");
  const proxies = await Promise.all(Array.from({ length: 12 }, () => runtime.ensureProxy()));
  assert.equal(new Set(proxies).size, 1);
  report("concurrent-proxy-reuse");
  await management.setProjectAccess(identityId, dev.id, "member");
  const grantStarted = performance.now();
  // Refresh authentication, but still allow for the provider's independently
  // observed authorization propagation delay (about 10 seconds in acceptance).
  await runtime.accessToken("default", false, true);
  const next = randomUUID();
  try {
    const deadline = Date.now() + 75_000;
    for (;;) {
      try {
        await runtime.write(ref, next);
        break;
      } catch (error) {
        if (!(error instanceof InfisicalError) || error.status !== 403 || Date.now() >= deadline)
          throw error;
      }
      await Bun.sleep(2000);
    }
  } catch (error) {
    const response = await fetch(`${await runtime.ensureProxy()}/api/v4/secrets/AC_ACCEPTANCE`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${await runtime.accessToken()}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        projectId: dev.id,
        environment: "dev",
        secretPath: "/",
        secretValue: next,
        type: "shared",
      }),
    });
    const diagnostic = (await response.json()) as { message?: unknown; error?: unknown };
    console.log(
      JSON.stringify({
        check: "synthetic-write-diagnostic",
        status: response.status,
        message: String(diagnostic.message).replaceAll(next, "[redacted]"),
        error: String(diagnostic.error),
      }),
    );
    throw error;
  }
  assert.equal(await runtime.read(ref), next);
  report("member-write-invalidates-native-cache");
  console.log(
    JSON.stringify({
      check: "role-change-propagation",
      durationMs: Math.round(performance.now() - grantStarted),
    }),
  );
  assert.equal(await runtime.read(ref, true), next);
  report("cloud-verifies-write");
  await runtime.delete(ref);
  await denied(() => runtime.read(ref, true));
  report("member-delete");
  await runtime.write(ref, value);
  assert.equal(await runtime.read(ref, true), value);
  report("member-create");
  const renewed = await runtime.accessToken("default", false, true);
  assert.notEqual(renewed, tokens[0]);
  report("explicit-authentication-refresh");
  await management.revokeProjectAccess(identityId, dev.id);
  const revokeStarted = performance.now();
  for (;;) {
    try {
      await runtime.read(ref, true);
    } catch (error) {
      if (error instanceof InfisicalError && [401, 403, 404].includes(error.status)) break;
      throw error;
    }
    if (performance.now() - revokeStarted > 75_000)
      throw new Error("Project revocation did not propagate within 75 seconds.");
    await Bun.sleep(2000);
  }
  report("project-revocation-cloud-denied");
  console.log(
    JSON.stringify({
      check: "revocation-propagation",
      durationMs: Math.round(performance.now() - revokeStarted),
    }),
  );
} finally {
  if (identityId) await management.deleteIdentity(identityId);
  for (const id of projects) await management.deleteProject(id);
  const proxy = await readPrivateJson<{ pid: number }>(join(directory, "default.proxy.json"));
  if (proxy) {
    try {
      process.kill(proxy.pid, "SIGTERM");
    } catch {
      /* Already stopped. */
    }
  }
  await rm(directory, { recursive: true });
  report("synthetic-projects-identities-and-local-state-cleaned");
}
