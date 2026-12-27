import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InfisicalHostRuntime } from "./infisical-host-runtime";
import { secretCatalog } from "./secret-catalog";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

test("configured scopes and shared locations are discoverable without authentication or operator credentials", async () => {
  const root = await mkdtemp(join(tmpdir(), "ac-secret-catalog-"));
  roots.push(root);
  const runtime = new InfisicalHostRuntime(root);
  await runtime.configure("tools", {
    siteUrl: "https://app.infisical.com",
    clientId: "private-id",
    clientSecret: "private-bootstrap",
    platformProjectId: "platform-project",
    platformEnvironment: "prod",
    platformPath: "/",
  });
  await runtime.configure(
    "admin",
    {
      siteUrl: "https://app.infisical.com",
      clientId: "operator-id",
      clientSecret: "operator-bootstrap",
    },
    true,
  );
  await symlink(join(root, "tools.identity.json"), join(root, "linked.identity.json"));
  const authenticate = spyOn(runtime, "accessToken");
  const calls: string[] = [];
  try {
    const reference = {
      connection: "tools",
      projectId: "dev-project",
      environment: "dev",
      path: "/api",
      key: "LINEAR_API_KEY",
    };
    const catalog = await secretCatalog(runtime, async (connection) => {
      calls.push(connection);
      return [reference, { ...reference, key: "OTHER_KEY" }];
    });
    expect(catalog.scopes).toEqual([
      { connection: "tools", projectId: "platform-project", environment: "prod", path: "/" },
      { connection: "tools", projectId: "dev-project", environment: "dev", path: "/api" },
    ]);
    expect(catalog.references).toHaveLength(2);
    expect(calls).toEqual(["tools"]);
    expect(authenticate).not.toHaveBeenCalled();
    expect(JSON.stringify(catalog)).not.toContain("private-");
    expect(JSON.stringify(catalog)).not.toContain("operator-");
  } finally {
    authenticate.mockRestore();
  }
});

test("a host without a secrets directory has an empty metadata catalog", async () => {
  const runtime = new InfisicalHostRuntime(join(tmpdir(), crypto.randomUUID()));
  expect(await secretCatalog(runtime, async () => [])).toEqual({ scopes: [], references: [] });
});
