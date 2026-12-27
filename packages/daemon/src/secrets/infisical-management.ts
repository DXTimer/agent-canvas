import { InfisicalHostRuntime } from "./infisical-host-runtime";
import { join } from "node:path";
import { readPrivateJson, withPrivateLock, writePrivateJson } from "./private-state";
import type { SecretIdentityAccess, SecretMachineIdentity } from "@agent-canvas/shared";

type IdentityMembership = {
  identityId: string;
  orgId: string;
  role: string;
  identity: { name: string; authMethods: string[] };
};

/** Free-plan authorization is project-wide, never environment/path/key-wide. */
export type HostProjectAccess = "viewer" | "member" | "no-access";

const APPLICATION_PROJECTS = [
  { name: "Agent Canvas credentials", slug: "agent-canvas-credentials", purpose: "platform" },
  { name: "Agent Canvas development", slug: "agent-canvas-development", purpose: "development" },
  { name: "Agent Canvas production", slug: "agent-canvas-production", purpose: "production" },
] as const;

export type InfisicalProjectCatalog = {
  organizationId: string;
  siteUrl: string;
  authorizationBoundary: "project";
  projects: Array<{
    id: string;
    name: string;
    slug: string;
    purpose: "platform" | "development" | "production";
  }>;
};

/** Administrative calls are explicit and never made by ordinary credential resolution. */
export class InfisicalManagement {
  constructor(
    readonly runtime: InfisicalHostRuntime,
    readonly connection = "default",
  ) {}

  private request<T>(method: string, endpoint: string, body?: unknown) {
    return this.runtime.request<T>(this.connection, method, endpoint, body, { operator: true });
  }

  async createProject(name: string, slug: string) {
    return (
      await this.request<{ project: { id: string; name: string; slug: string } }>(
        "POST",
        "/api/v1/projects",
        {
          projectName: name,
          slug,
          type: "secret-manager",
          shouldCreateDefaultEnvs: true,
        },
      )
    ).project;
  }

  async ensureProject(name: string, slug: string) {
    const { projects } = await this.request<{
      projects: Array<{ id: string; name: string; slug: string }>;
    }>("GET", "/api/v1/projects");
    return (
      projects.find((project) => project.slug === slug) ?? (await this.createProject(name, slug))
    );
  }

  async initializeProjects(): Promise<InfisicalProjectCatalog> {
    const config = await this.runtime.connection(this.connection, true);
    const catalog: InfisicalProjectCatalog = {
      organizationId: await this.organizationId(),
      siteUrl: config.siteUrl,
      authorizationBoundary: "project",
      projects: [],
    };
    for (const input of APPLICATION_PROJECTS) {
      const project = await this.ensureProject(input.name, input.slug);
      catalog.projects.push({
        id: project.id,
        name: project.name,
        slug: project.slug,
        purpose: input.purpose,
      });
    }
    await writePrivateJson(
      join(this.runtime.directory, `${this.connection}.catalog.json`),
      catalog,
    );
    return catalog;
  }

  async enrollLocalHost(hostName: string, reuseIdentityId?: string) {
    if (!hostName.trim() || hostName.length > 160)
      throw new Error("A host name up to 160 characters is required.");
    return withPrivateLock(this.runtime.directory, `${this.connection}-enroll`, async () => {
      if ((await this.runtime.status(this.connection)).configured)
        throw new Error(
          "This host is already enrolled. Change its project grants explicitly instead of creating another identity.",
        );
      const operator = await this.runtime.connection(this.connection, true);
      const catalog = await readPrivateJson<InfisicalProjectCatalog>(
        join(this.runtime.directory, `${this.connection}.catalog.json`),
      );
      const identity = reuseIdentityId
        ? await this.reuseHostIdentity(reuseIdentityId, hostName.trim())
        : await this.createHostIdentity(
            await this.organizationId(),
            `Agent Canvas: ${hostName.trim()}`,
          );
      const { clientSecretId: _clientSecretId, ...credentials } = identity;
      // Persist bootstrap credentials immediately and only outside the repository.
      // Enrollment itself grants no project access.
      await this.runtime.configure(this.connection, {
        siteUrl: operator.siteUrl,
        ...credentials,
        platformProjectId: catalog?.projects.find((project) => project.purpose === "platform")?.id,
        platformEnvironment: "prod",
        platformPath: "/",
        productionProjectIds:
          catalog?.projects
            .filter((project) => project.purpose === "production")
            .map((project) => project.id) ?? [],
      });
      await this.runtime.accessToken(this.connection);
      return {
        identityId: identity.identityId,
        hostName,
        projectAccess: reuseIdentityId ? "inherited" : "none",
        authorizationBoundary: "project",
      };
    });
  }

  async organizationId() {
    const token = await this.runtime.accessToken(this.connection, true);
    let orgId: unknown;
    try {
      orgId = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).orgId;
    } catch {
      throw new Error("Unable to determine the operator organization.");
    }
    if (typeof orgId !== "string" || !/^[a-zA-Z0-9_-]+$/.test(orgId))
      throw new Error("Unable to determine the operator organization.");
    return orgId;
  }

  async createHostIdentity(organizationId: string, name: string) {
    const { identity } = await this.request<{ identity: { id: string; name: string } }>(
      "POST",
      "/api/v1/identities",
      {
        organizationId,
        name,
        role: "no-access",
      },
    );
    try {
      const { identityUniversalAuth } = await this.request<{
        identityUniversalAuth: { clientId: string };
      }>("POST", `/api/v1/auth/universal-auth/identities/${identity.id}`, {
        accessTokenTTL: 3600,
        accessTokenMaxTTL: 86400,
        accessTokenNumUsesLimit: 0,
      });
      const { clientSecret, clientSecretData } = await this.request<{
        clientSecret: string;
        clientSecretData: { id: string };
      }>("POST", `/api/v1/auth/universal-auth/identities/${identity.id}/client-secrets`, {
        description: "Agent Canvas host bootstrap",
        ttl: 0,
        numUsesLimit: 0,
      });
      if (!identityUniversalAuth.clientId || !clientSecret)
        throw new Error("Infisical did not return host bootstrap credentials.");
      return {
        identityId: identity.id,
        clientId: identityUniversalAuth.clientId,
        clientSecret,
        clientSecretId: clientSecretData.id,
      };
    } catch (error) {
      // An unconfigured No Access identity has never been distributed or granted access.
      await this.deleteIdentity(identity.id).catch(() => {
        throw new Error(
          `Host identity setup failed; remove the unconfigured identity ${identity.id} in Infisical before retrying.`,
        );
      });
      throw error;
    }
  }

  /** Explicit management inventory. Never called by resolution or routine status. */
  async reusableIdentities(): Promise<SecretMachineIdentity[]> {
    const orgId = await this.organizationId();
    const result: SecretMachineIdentity[] = [];
    for (let offset = 0; ; offset += 100) {
      const page = await this.request<{
        identityMemberships: IdentityMembership[];
        totalCount: number;
      }>(
        "GET",
        `/api/v2/organizations/${encodeURIComponent(orgId)}/identity-memberships?limit=100&offset=${offset}`,
      );
      for (const item of page.identityMemberships) {
        if (
          item.orgId === orgId &&
          item.role === "no-access" &&
          item.identity.authMethods.includes("universal-auth")
        )
          result.push({ identityId: item.identityId, name: item.identity.name });
      }
      if (
        offset + page.identityMemberships.length >= page.totalCount ||
        !page.identityMemberships.length
      )
        return result;
    }
  }

  async assertReusableIdentity(identityId: string): Promise<SecretMachineIdentity> {
    const orgId = await this.organizationId();
    const { identity } = await this.request<{ identity: IdentityMembership }>(
      "GET",
      `/api/v1/identities/${encodeURIComponent(identityId)}`,
    );
    if (
      identity.identityId !== identityId ||
      identity.orgId !== orgId ||
      identity.role !== "no-access" ||
      !identity.identity.authMethods.includes("universal-auth")
    )
      throw new Error(
        "Reuse requires a No Access organization identity with Universal Auth in this connection's organization. Administrative identities cannot be distributed.",
      );
    return { identityId, name: identity.identity.name };
  }

  async identityAccess(identityId: string): Promise<SecretIdentityAccess> {
    const identity = await this.assertReusableIdentity(identityId);
    const { projects } = await this.request<{ projects: Array<{ id: string; name: string }> }>(
      "GET",
      "/api/v1/projects",
    );
    const access = await Promise.all(
      projects.map(async (project) => {
        const membership = (await this.projectMemberships(project.id)).find(
          (entry) => entry.identityId === identityId,
        );
        return membership
          ? {
              projectId: project.id,
              name: project.name,
              roles: membership.roles.map((entry) => entry.role).sort(),
            }
          : undefined;
      }),
    );
    return {
      ...identity,
      projects: access
        .filter((entry) => entry !== undefined)
        .sort((a, b) => a.projectId.localeCompare(b.projectId)),
    };
  }

  /** Reuse permissions, not another host's bootstrap secret. Never alter auth settings. */
  async reuseHostIdentity(identityId: string, hostName: string) {
    await this.assertReusableIdentity(identityId);
    const { identityUniversalAuth } = await this.request<{
      identityUniversalAuth: { clientId: string };
    }>("GET", `/api/v1/auth/universal-auth/identities/${encodeURIComponent(identityId)}`);
    if (!identityUniversalAuth.clientId)
      throw new Error("Identity has no Universal Auth client ID.");
    const { clientSecret, clientSecretData } = await this.request<{
      clientSecret: string;
      clientSecretData: { id: string };
    }>(
      "POST",
      `/api/v1/auth/universal-auth/identities/${encodeURIComponent(identityId)}/client-secrets`,
      {
        description: `Agent Canvas host: ${hostName}`,
        ttl: 0,
        numUsesLimit: 0,
      },
    );
    if (!clientSecret || !clientSecretData?.id)
      throw new Error("Infisical did not return host bootstrap credentials.");
    return {
      identityId,
      clientId: identityUniversalAuth.clientId,
      clientSecret,
      clientSecretId: clientSecretData.id,
    };
  }

  async revokeClientSecret(identityId: string, clientSecretId: string) {
    await this.request(
      "POST",
      `/api/v1/auth/universal-auth/identities/${encodeURIComponent(identityId)}/client-secrets/${encodeURIComponent(clientSecretId)}/revoke`,
    );
  }

  async projectMemberships(projectId: string) {
    const memberships: Array<{
      identityId: string;
      roles: Array<{ role: string }>;
      identity: { name: string };
    }> = [];
    for (let offset = 0; ; offset += 100) {
      const page = await this.request<{
        identityMemberships: typeof memberships;
        totalCount: number;
      }>(
        "GET",
        `/api/v1/projects/${encodeURIComponent(projectId)}/memberships/identities?limit=100&offset=${offset}`,
      );
      memberships.push(...page.identityMemberships);
      if (memberships.length >= page.totalCount || !page.identityMemberships.length)
        return memberships;
    }
  }

  async grantProjectAccess(
    identityId: string,
    projectId: string,
    role: HostProjectAccess = "viewer",
  ) {
    this.assertRole(role);
    const membership = (await this.projectMemberships(projectId)).find(
      (entry) => entry.identityId === identityId,
    );
    if (membership) await this.setProjectAccess(identityId, projectId, role);
    else await this.addProjectMembership(identityId, projectId, role);
    return {
      identityId,
      projectId,
      role,
      authorizationBoundary: "project",
      propagation: "pending-provider-enforcement",
    };
  }

  async addProjectMembership(
    identityId: string,
    projectId: string,
    role: HostProjectAccess = "viewer",
  ) {
    this.assertRole(role);
    await this.request(
      "POST",
      `/api/v1/projects/${encodeURIComponent(projectId)}/memberships/identities/${encodeURIComponent(identityId)}`,
      { role },
    );
  }

  async setProjectAccess(identityId: string, projectId: string, role: HostProjectAccess) {
    this.assertRole(role);
    await this.request(
      "PATCH",
      `/api/v1/projects/${encodeURIComponent(projectId)}/memberships/identities/${encodeURIComponent(identityId)}`,
      { roles: [{ role }] },
    );
  }

  async revokeProjectAccess(identityId: string, projectId: string) {
    // A retried revocation may only need to deliver the host-side cache refresh.
    // No membership is already the requested cloud state; don't re-create it.
    if (
      !(await this.projectMemberships(projectId)).some((entry) => entry.identityId === identityId)
    )
      return;
    await this.request(
      "DELETE",
      `/api/v1/projects/${encodeURIComponent(projectId)}/memberships/identities/${encodeURIComponent(identityId)}`,
    );
  }

  private assertRole(role: HostProjectAccess) {
    if (!["no-access", "viewer", "member"].includes(role))
      throw new Error(
        "Host access must use No Access, Viewer, or Member; grants cover the whole project.",
      );
  }

  async deleteIdentity(id: string) {
    await this.request("DELETE", `/api/v1/identities/${encodeURIComponent(id)}`);
  }
  async deleteProject(id: string) {
    await this.request("DELETE", `/api/v1/projects/${encodeURIComponent(id)}`);
  }
}
