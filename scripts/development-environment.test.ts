import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import {
  loadProjectEnvironments,
  ProjectEnvironmentResolver,
} from "../packages/daemon/src/secrets/project-environments";
import { developmentEnvironment } from "./development-environment";

const project = resolve(import.meta.dir, "..");
const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "ac-development-environment-"));
  roots.push(root);
  await mkdir(join(root, ".agent-canvas/local"), { recursive: true });
  await writeFile(
    join(root, ".agent-canvas/environments.json"),
    await readFile(join(project, ".agent-canvas/environments.json")),
  );
  return root;
}
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

test("Agent Canvas specification contains no invented application secrets or production inheritance", async () => {
  const spec = await loadProjectEnvironments(await fixture());
  expect(spec.environments.development.targets.app.secrets).toEqual({});
  expect(spec.environments.development.targets.app.file).toBe(".env");
  expect(spec.environments.production.targets.app).toEqual({
    defaults: { NODE_ENV: "production" },
    secrets: {},
  });
});
test("startup prepares once from declared local inputs and strips bootstrap credentials", async () => {
  const root = await fixture();
  await writeFile(join(root, ".env"), "LOCAL_ONLY=stale-output\n");
  await writeFile(
    join(root, ".agent-canvas/local/development.env"),
    "LOCAL_ONLY=declared\nAGENT_CANVAS_DAEMON_PORT=4999\n",
  );
  class CountingResolver extends ProjectEnvironmentResolver {
    calls = 0;
    override async resolve(...args: Parameters<ProjectEnvironmentResolver["resolve"]>) {
      this.calls++;
      return super.resolve(...args);
    }
  }
  const resolver = new CountingResolver();
  const env = await developmentEnvironment(
    root,
    {
      PATH: "/bin",
      INFISICAL_CLIENT_ID: "id",
      INFISICAL_CLIENT_SECRET: "secret",
      INFISICAL_TOKEN: "token",
      INFISICAL_ACCESS_TOKEN: "access",
    },
    resolver,
  );
  expect(resolver.calls).toBe(1);
  expect(env).toEqual({ PATH: "/bin", LOCAL_ONLY: "declared", AGENT_CANVAS_DAEMON_PORT: "4999" });
});
test("fresh checkout needs no local overrides and generated output is not read as a source", async () => {
  const root = await fixture();
  await writeFile(join(root, ".env"), "UNDECLARED=stale\n");
  expect(await developmentEnvironment(root, { PATH: "/bin" })).toEqual({ PATH: "/bin" });
});
test("worktrees prepare their own environment and never link development or production files", async () => {
  const config = JSON.parse(await readFile(join(project, ".wt/worktrees.json"), "utf8"));
  expect(config.symlinks).toBeUndefined();
  expect(config["setup-worktree"]).toEqual([
    "bun install",
    "bun --no-env-file packages/daemon/src/cli.ts env render development",
  ]);
  const startup = await readFile(join(project, "scripts/dev.mjs"), "utf8");
  expect(startup).toContain("await developmentEnvironment()");
  expect(startup).not.toContain('"run", "dev:daemon"');
  expect(startup).not.toContain('"run", "dev:control"');
});
test("explicit production delivery excludes local application values", async () => {
  const root = await fixture();
  await writeFile(join(root, ".agent-canvas/local/development.env"), "LOCAL_ONLY=private\n");
  const result = await new ProjectEnvironmentResolver().resolve(root, "production", "app");
  expect(result.app.resolved.values).toEqual({ NODE_ENV: "production" });
  expect(
    Object.keys(
      parseEnv(await readFile(join(root, ".agent-canvas/local/development.env"), "utf8")),
    ),
  ).toEqual(["LOCAL_ONLY"]);
});
