import { expect, test } from "bun:test";
import { verifyGitHubRepositoryCredential } from "./github-verification";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { createIntegrationCatalog } from "./catalog";
import { createIntegrationAuthorizations } from "./authorizations";

test("release setup requests repository write scopes through ordinary human authorization", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const catalog = createIntegrationCatalog({
    db,
    hostId: "host",
    now: () => "2026-09-25T00:00:00Z",
    assertLocalWritable() {},
  });
  const authorizations = createIntegrationAuthorizations({
    db,
    catalog,
    now: () => "2026-09-25T00:00:00Z",
    assertLocalWritable() {},
  });
  const plan = catalog.proposeSetup({
    definitionId: "github",
    instanceLabel: "Repo releases",
    objective: "Release an approved commit",
    routeId: "native-github-release-workflows",
    capabilityProfileIds: ["release-automation"],
    config: instance.config,
    requestSurface: "control_form",
  });
  const pending = authorizations.createRequest(plan.id);
  expect(pending.request.state).toBe("awaiting_user");
  expect(pending.requirements[0].scopes).toEqual([
    "pull_requests:read",
    "contents:write",
    "webhooks:write",
  ]);
  expect(
    db.prepare("SELECT COUNT(*) AS count FROM integration_authorization_bindings").get(),
  ).toEqual({ count: 0 });
  db.close();
});

const instance = {
  config: { githubHost: "github.com", repositoryId: "123", repositoryFullName: "owner/repository" },
};
function provider(repositoryId = 123, status = 200) {
  const calls: Array<{ url: string; method?: string; redirect?: string }> = [];
  const request = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method, redirect: init?.redirect });
      const path = new URL(String(url)).pathname;
      return Response.json(
        path === "/user"
          ? { login: "test-owner" }
          : path === "/repos/owner/repository"
            ? { id: repositoryId, full_name: "owner/repository" }
            : [],
        { status },
      );
    },
    { preconnect: fetch.preconnect },
  ) as typeof fetch;
  return { request, calls };
}

test("checks the exact repository with read-only calls and does not assert write permission", async () => {
  const { request, calls } = provider();
  const result = await verifyGitHubRepositoryCredential(instance, "synthetic-token", true, request);
  expect(result.subject).toEqual(instance.config);
  expect(result.detail).toContain("write permissions remain unverified");
  expect(calls).toHaveLength(5);
  expect(calls.every((call) => call.method === "GET" && call.redirect === "error")).toBe(true);
  expect(calls.at(-1)?.url).toEndWith("/hooks?per_page=1");
});

test("rejects a different repository and sanitized provider denial", async () => {
  const wrong = provider(456);
  await expect(
    verifyGitHubRepositoryCredential(instance, "synthetic-token", true, wrong.request),
  ).rejects.toThrow("repository identity");
  expect(wrong.calls).toHaveLength(2);
  await expect(
    verifyGitHubRepositoryCredential(instance, "synthetic-token", true, provider(123, 403).request),
  ).rejects.toThrow("HTTP 403");
});

test("trigger-only verification does not require webhook administration", async () => {
  const { request, calls } = provider();
  await verifyGitHubRepositoryCredential(instance, "synthetic-token", false, request);
  expect(calls).toHaveLength(3);
  expect(calls.some((call) => call.url.includes("hooks"))).toBe(false);
});
