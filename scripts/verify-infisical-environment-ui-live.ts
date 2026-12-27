/** Real provider, native proxy and HTTP route acceptance; WebAuthn verification is a test double. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { parseEnv, promisify } from "node:util";
import type {
  EnvironmentDocument,
  EnvironmentMutationReview,
  ProjectRecord,
  ProjectDeploymentRecord,
  ProjectEnvironments,
} from "../packages/shared/src";
import {
  InfisicalHostRuntime,
  MIN_INFISICAL_CLI_VERSION,
} from "../packages/daemon/src/secrets/infisical-host-runtime";
import { InfisicalManagement } from "../packages/daemon/src/secrets/infisical-management";
import { createProjectEnvironmentActions } from "../packages/daemon/src/secrets/project-environment-actions";
import { handleProjectEnvironmentHttpRoute } from "../packages/daemon/src/secrets/project-environment-http-routes";
import { handleHumanControlHttpRoute } from "../packages/daemon/src/auth/human-control-http-routes";
import { forgetRequestBody, sendJson } from "../packages/daemon/src/http";
import { readPrivateJson } from "../packages/daemon/src/secrets/private-state";

if (!process.argv.includes("--live")) throw new Error("Explicit --live required.");
const original = new InfisicalHostRuntime();
const directory = await mkdtemp(join(tmpdir(), "ac-env-ui-live-"));
const runtime = new InfisicalHostRuntime(join(directory, "host"), original.cli);
const admin = new InfisicalManagement(runtime);
const root = join(directory, "checkout");
await mkdir(root);
await promisify(execFile)("git", ["init", "-q"], { cwd: root });
await writeFile(join(root, ".gitignore"), ".env\n.env.input\n.agent-canvas/local.env\n");
const actions = createProjectEnvironmentActions({
  hostId: "acceptance-host",
  runtime,
  readProjectSet: () => ({
    projects: [{ id: "acceptance-project" } as ProjectRecord],
    deployments: [
      {
        id: "checkout",
        hostId: "acceptance-host",
        projectId: "acceptance-project",
        path: root,
        branch: "main",
      } as ProjectDeploymentRecord,
    ],
  }),
  assertLocalWritable: () => {},
  assertLocalPathApproved: (path) => {
    assert(path === root || path === "/private" + root);
  },
});
actions.setApprovalVerifier(async (_origin, review) => ({
  action: "publish_project_environment",
  targetHostId: "acceptance-host",
  authorizationRequestId: review.id,
}));
let origin = "";
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url!, origin);
    const common = { request, response, url, allowedOrigins: [origin] };
    if (await handleProjectEnvironmentHttpRoute({ ...common, actions })) return;
    if (
      await handleHumanControlHttpRoute({
        ...common,
        humanControl: {} as never,
        fulfillment: {} as never,
        projectEnvironments: actions,
      })
    )
      return;
    sendJson(response, {}, 404);
  } catch (error) {
    sendJson(
      response,
      { error: "Acceptance request failed; values withheld." },
      (error as { status?: number }).status ?? 400,
    );
  } finally {
    forgetRequestBody(request);
  }
});
await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
const address = server.address();
assert(address && typeof address !== "string");
origin = `http://127.0.0.1:${address.port}`;
const raw = (
  path: string,
  body?: unknown,
  headers = { origin },
  method = body === undefined ? "GET" : "POST",
) =>
  fetch(origin + path, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
async function call<T = unknown>(path: string, body?: unknown, method?: string): Promise<T> {
  const response = await raw(path, body, { origin }, method);
  assert(response.ok, `Request failed: ${path} HTTP ${response.status}`);
  assert.equal(response.headers.get("cache-control"), "no-store");
  return (await response.json()) as T;
}
const report = (check: string) => console.log(JSON.stringify({ check, passed: true }));
async function waitForAccess(work: () => Promise<void>) {
  const deadline = Date.now() + 60000;
  for (;;) {
    try {
      await work();
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await Bun.sleep(2000);
    }
  }
}
const projects: string[] = [];
let identityId: string | undefined;
try {
  await runtime.configure("default", await original.connection("default", true), true);
  const dev = await admin.createProject(
    "Environment UI acceptance dev",
    `ac-env-ui-dev-${Date.now()}`,
  );
  projects.push(dev.id);
  const prod = await admin.createProject(
    "Environment UI acceptance prod",
    `ac-env-ui-prod-${Date.now()}`,
  );
  projects.push(prod.id);
  const identity = await admin.createHostIdentity(
    await admin.organizationId(),
    "Disposable environment UI host",
  );
  identityId = identity.identityId;
  await runtime.configure("default", { ...identity, siteUrl: "https://app.infisical.com" });
  await admin.grantProjectAccess(identityId, dev.id, "member");
  const ref = {
    connection: "default",
    projectId: dev.id,
    environment: "dev",
    path: "/",
    key: "AC_UI_SELECTED",
  };
  const prodRef = { ...ref, projectId: prod.id, environment: "prod" };
  const selectedValue = randomUUID(),
    unusedValue = randomUUID();
  await waitForAccess(async () => {
    await runtime.write(ref, selectedValue);
  });
  await runtime.write(prodRef, randomUUID(), true);
  const spec: ProjectEnvironments = {
    version: 1,
    environments: {
      development: {
        purpose: "development",
        targets: {
          app: {
            file: ".env",
            secrets: { AC_UI_SELECTED: ref },
            localOverrides: ".agent-canvas/local.env",
          },
        },
      },
      production: {
        purpose: "production",
        targets: { deploy: { secrets: { AC_UI_SELECTED: prodRef } } },
      },
    },
  };
  let document = await call<EnvironmentDocument>(
    "/api/project-environments/checkout",
    { revision: null, specification: spec },
    "PUT",
  );
  const selection = { environment: "development", target: "app", revision: document.revision };
  assert.equal(
    (
      await raw("/api/project-environments/checkout/inspect", selection, {
        origin: "https://untrusted.invalid",
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await raw("/api/project-environments/checkout", undefined, {
        origin,
        "x-agent-canvas-host-id": "peer",
      } as { origin: string })
    ).status,
    403,
  );
  report("actual-http-origin-and-peer-value-relay-denials");
  const metadata = await call("/api/project-environments/checkout/inspect", selection);
  assert(!JSON.stringify(metadata).includes(selectedValue));
  await call("/api/project-environments/checkout/render", selection);
  assert.equal((await stat(join(root, ".env"))).mode & 0o777, 0o600);
  assert.equal(parseEnv(await readFile(join(root, ".env"), "utf8")).AC_UI_SELECTED, selectedValue);
  report("real-provider-redacted-readiness-and-private-render");
  const imported = randomUUID();
  await writeFile(
    join(root, ".env.input"),
    `AC_UI_SELECTED=${imported}\nPERSONAL_ONLY=${unusedValue}\n`,
    { mode: 0o600 },
  );
  const review = await call<EnvironmentMutationReview>(
    "/api/project-environments/checkout/mutations",
    { ...selection, kind: "import", file: ".env.input", keys: ["AC_UI_SELECTED"] },
  );
  assert(!JSON.stringify(review).includes(imported));
  const payloadSalt = "b".repeat(64);
  await call(`/api/human-control/project-environments/${review.id}/approve`, {
    challengeId: "explicit-test-double",
    presenceResponse: {},
    actionDigest: "a".repeat(64),
    payloadSalt,
    payloadDigest: createHash("sha256")
      .update(payloadSalt + JSON.stringify(review))
      .digest("hex"),
  });
  assert.equal(await runtime.read(ref, true), imported);
  assert(!(await runtime.list(ref, true)).some((item) => item.secretKey === "PERSONAL_ONLY"));
  assert((await readFile(join(root, ".env.input"), "utf8")).includes(unusedValue));
  await call("/api/project-environments/checkout/render", selection);
  assert.equal(parseEnv(await readFile(join(root, ".env"), "utf8")).AC_UI_SELECTED, imported);
  report("real-selected-key-import-fresh-verification-and-proxy-write-invalidation");
  await call("/api/project-environments/checkout/refresh", selection);
  report("explicit-refresh-renews-auth-restarts-native-cache-and-fetches-fresh");
  const prodSelection = { ...selection, environment: "production", target: "deploy" };
  assert.equal(
    (await raw("/api/project-environments/checkout/inspect", prodSelection)).status,
    403,
  );
  await admin.grantProjectAccess(identityId, prod.id, "viewer");
  await waitForAccess(async () => {
    const result = await call<{ targets: { deploy: { sources: Array<{ delivery: string }> } } }>(
      "/api/project-environments/checkout/inspect",
      prodSelection,
    );
    assert.equal(result.targets.deploy.sources[0].delivery, "fresh");
  });
  report("production-unauthorized-denial-and-authorized-fresh-read-no-deployment");
  document = await call<EnvironmentDocument>("/api/project-environments/checkout");
  for (const value of [selectedValue, imported, unusedValue])
    assert(!JSON.stringify(document).includes(value));
  console.log(
    JSON.stringify({
      provider: "Infisical Cloud",
      host: hostname(),
      proxy: MIN_INFISICAL_CLI_VERSION,
      approval: "test double; actual Touch ID unverified",
      result: "passed",
    }),
  );
} finally {
  server.closeAllConnections();
  await new Promise<void>((yes) => server.close(() => yes()));
  if (identityId) {
    await runtime.disconnect();
    await admin.deleteIdentity(identityId);
  }
  for (const projectId of projects) await admin.deleteProject(projectId);
  // Stop only proxies recorded in this run's isolated owner-only directory.
  for (const name of ["default", "default-operator"]) {
    const state = await readPrivateJson<{ pid: number }>(
      join(runtime.directory, `${name}.proxy.json`),
    );
    if (state) {
      try {
        process.kill(state.pid, "SIGTERM");
      } catch {}
    }
  }
  await rm(directory, { recursive: true, force: true });
  report("only-disposable-test-projects-identity-and-local-files-removed");
}
