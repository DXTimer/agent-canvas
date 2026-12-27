import { expect, test } from "bun:test";
import { githubWorkflowTriggerIngressAuthority } from "./github-trigger-ingress-identity";

function identity() {
  return {
    integrationId: "github-main",
    definitionId: "github",
    definitionVersion: 1,
    bindingId: "binding-main",
    hostId: "host-local",
    authorizationProfileId: "webhook-and-pull-request-read",
    capabilities: ["repository_metadata", "pull_request_lifecycle_events"],
    scopes: ["repository:read", "pull_requests:read"],
    repositorySubject: {
      githubHost: "github.com",
      repositoryId: "1306760862",
      repositoryFullName: "DXTimer/agent-canvas",
    },
  };
}

test("canonicalizes credential-free binding sets and makes rotation observable", () => {
  const expected = githubWorkflowTriggerIngressAuthority(identity());
  expect(expected).toEqual({
    definitionId: "github",
    definitionVersion: 1,
    bindingDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
  });
  expect(
    githubWorkflowTriggerIngressAuthority({
      ...identity(),
      capabilities: [...identity().capabilities].reverse(),
      scopes: [...identity().scopes].reverse(),
    }),
  ).toEqual(expected);
  expect(
    githubWorkflowTriggerIngressAuthority({ ...identity(), bindingId: "binding-rotated" })
      .bindingDigest,
  ).not.toBe(expected.bindingDigest);
  expect(
    githubWorkflowTriggerIngressAuthority({
      ...identity(),
      repositorySubject: { ...identity().repositorySubject, repositoryId: "42" },
    }).bindingDigest,
  ).not.toBe(expected.bindingDigest);
});

test("fails closed on extra, duplicate, or ineligible identity metadata", () => {
  expect(() =>
    githubWorkflowTriggerIngressAuthority({ ...identity(), token: "secret" } as ReturnType<
      typeof identity
    >),
  ).toThrow("must contain only its declared credential-free fields");
  expect(() =>
    githubWorkflowTriggerIngressAuthority({
      ...identity(),
      repositorySubject: {
        ...identity().repositorySubject,
        webhookSecret: "secret",
      } as ReturnType<typeof identity>["repositorySubject"],
    }),
  ).toThrow("GitHub repository subject must contain only");
  expect(() =>
    githubWorkflowTriggerIngressAuthority({
      ...identity(),
      capabilities: ["pull_request_lifecycle_events", "pull_request_lifecycle_events"],
    }),
  ).toThrow("must not contain duplicates");
  expect(() =>
    githubWorkflowTriggerIngressAuthority({
      ...identity(),
      authorizationProfileId: "ambient-token",
    }),
  ).toThrow("authorization profile is ineligible");
  expect(() =>
    githubWorkflowTriggerIngressAuthority({ ...identity(), integrationId: " github-main" }),
  ).toThrow("Integration id is invalid");
});

test("accepts repository identities at the installed schema boundary", () => {
  const repositoryFullName = `${"o".repeat(100)}/${"r".repeat(100)}`;
  expect(repositoryFullName).toHaveLength(201);
  expect(
    githubWorkflowTriggerIngressAuthority({
      ...identity(),
      repositorySubject: { ...identity().repositorySubject, repositoryFullName },
    }).bindingDigest,
  ).toMatch(/^sha256:[0-9a-f]{64}$/u);
});
