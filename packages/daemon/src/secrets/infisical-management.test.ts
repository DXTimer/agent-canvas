import { writePrivateJson } from "./private-state";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { InfisicalHostRuntime } from "./infisical-host-runtime";
import { InfisicalManagement } from "./infisical-management";

// Provider response contracts only. Real sharing is exercised by the live acceptance script.
function fixture() {
  const calls: Array<{ method: string; endpoint: string; body: unknown }> = [];
  let role = "no-access";
  let orgId = "org";
  let authMethods = ["universal-auth"];
  const identity = () => ({
    identityId: "runtime",
    orgId,
    role,
    identity: { name: "Shared runtime", authMethods },
  });
  class Runtime extends InfisicalHostRuntime {
    override async accessToken() {
      return `header.${Buffer.from(JSON.stringify({ orgId: "org" })).toString("base64url")}.signature`;
    }
    override async request<T>(
      _name: string,
      method: string,
      endpoint: string,
      body?: unknown,
      options?: { operator?: boolean },
    ): Promise<T> {
      expect(options?.operator).toBe(true);
      calls.push({ method, endpoint, body });
      if (endpoint.startsWith("/api/v2/organizations/org/identity-memberships"))
        return {
          identityMemberships: [
            identity(),
            { ...identity(), identityId: "admin", role: "admin" },
            {
              ...identity(),
              identityId: "no-auth",
              identity: { name: "No UA", authMethods: ["token-auth"] },
            },
          ],
          totalCount: 3,
        } as T;
      if (endpoint === "/api/v1/identities/runtime") return { identity: identity() } as T;
      if (endpoint === "/api/v1/auth/universal-auth/identities/runtime")
        return { identityUniversalAuth: { clientId: "shared-client" } } as T;
      if (endpoint === "/api/v1/auth/universal-auth/identities/runtime/client-secrets")
        return {
          clientSecret: "fresh-host-secret",
          clientSecretData: { id: "new-secret-id" },
        } as T;
      if (endpoint.endsWith("/client-secrets/new-secret-id/revoke")) return {} as T;
      if (endpoint === "/api/v1/projects")
        return { projects: [{ id: "prod", name: "Production outside local catalog" }] } as T;
      if (endpoint.startsWith("/api/v1/projects/prod/memberships/identities"))
        return {
          identityMemberships: [
            {
              identityId: "runtime",
              roles: [{ role: "viewer" }],
              identity: { name: "Shared runtime" },
            },
          ],
          totalCount: 1,
        } as T;
      throw new Error(`Unexpected management request: ${method} ${endpoint}`);
    }
  }
  return {
    admin: new InfisicalManagement(new Runtime()),
    calls,
    role: (value: string) => {
      role = value;
    },
    organization: (value: string) => {
      orgId = value;
    },
    methods: (value: string[]) => {
      authMethods = value;
    },
  };
}

test("identity reuse inventory excludes administrative identities and unsupported authentication", async () => {
  const f = fixture();
  expect(await f.admin.reusableIdentities()).toEqual([
    { identityId: "runtime", name: "Shared runtime" },
  ]);
  expect(f.calls.every((call) => call.method === "GET")).toBe(true);
});

test("identity reuse creates a labeled per-host secret without creating an identity or altering shared auth settings", async () => {
  const f = fixture();
  expect(await f.admin.reuseHostIdentity("runtime", "Host B")).toEqual({
    identityId: "runtime",
    clientId: "shared-client",
    clientSecret: "fresh-host-secret",
    clientSecretId: "new-secret-id",
  });
  expect(f.calls.filter((call) => call.method !== "GET")).toEqual([
    {
      method: "POST",
      endpoint: "/api/v1/auth/universal-auth/identities/runtime/client-secrets",
      body: { description: "Agent Canvas host: Host B", ttl: 0, numUsesLimit: 0 },
    },
  ]);
});

test("reuse validates organization, org No Access role and Universal Auth before issuing any client secret", async () => {
  for (const change of [
    (f: ReturnType<typeof fixture>) => f.role("admin"),
    (f: ReturnType<typeof fixture>) => f.organization("other"),
    (f: ReturnType<typeof fixture>) => f.methods(["token-auth"]),
  ]) {
    const f = fixture();
    change(f);
    await expect(f.admin.reuseHostIdentity("runtime", "Host B")).rejects.toThrow(
      "Administrative identities cannot be distributed",
    );
    expect(f.calls.every((call) => call.method === "GET")).toBe(true);
  }
});

test("inherited access includes project memberships outside Agent Canvas's managed catalog", async () => {
  const f = fixture();
  expect(await f.admin.identityAccess("runtime")).toEqual({
    identityId: "runtime",
    name: "Shared runtime",
    projects: [{ projectId: "prod", name: "Production outside local catalog", roles: ["viewer"] }],
  });
});

test("credential cleanup revokes the exact new client secret, not the shared identity", async () => {
  const f = fixture();
  await f.admin.revokeClientSecret("runtime", "new-secret-id");
  expect(f.calls).toEqual([
    {
      method: "POST",
      endpoint:
        "/api/v1/auth/universal-auth/identities/runtime/client-secrets/new-secret-id/revoke",
      body: undefined,
    },
  ]);
});

test("setup initializes only Agent Canvas projects and rewrites the local catalog on rerun", async () => {
  const directory = await mkdtemp(join(tmpdir(), "catalog-test-"));
  const projects = [{ id: "other", name: "Other project", slug: "other" }];
  class Runtime extends InfisicalHostRuntime {
    override async connection() {
      return { siteUrl: "https://example.test", clientId: "fixture", clientSecret: "fixture" };
    }
    override async request<T>(
      _name: string,
      method: string,
      endpoint: string,
      body?: unknown,
    ): Promise<T> {
      expect(endpoint).toBe("/api/v1/projects");
      if (method === "GET") return { projects } as T;
      expect(method).toBe("POST");
      const { projectName, slug } = body as { projectName: string; slug: string };
      const project = { id: slug, slug, name: projectName };
      projects.push(project);
      return { project } as T;
    }
  }
  try {
    const admin = new InfisicalManagement(new Runtime(directory));
    admin.organizationId = async () => "org";
    const catalog = await admin.initializeProjects();
    expect(catalog.projects.map(({ slug, purpose }) => [slug, purpose])).toEqual([
      ["agent-canvas-credentials", "platform"],
      ["agent-canvas-development", "development"],
      ["agent-canvas-production", "production"],
    ]);
    const path = join(directory, "default.catalog.json");
    await writePrivateJson(path, {
      ...catalog,
      projects: [...catalog.projects, { ...projects[0], purpose: "production" }],
    });
    expect(await admin.initializeProjects()).toEqual(catalog);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(catalog);
    expect(projects).toHaveLength(4);
    expect(projects[0]?.slug).toBe("other");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
