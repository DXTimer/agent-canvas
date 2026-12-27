import { expect, test } from "bun:test";
import { apiPath, matchApiRoute } from "./api-routes";
import { WORKFLOW_HERALD_ROUTES } from "./api-routes-workflow-herald";
import {
  bootstrapWorkflowHeraldSourceRequestSchema,
  bindWorkflowHeraldSourceRequestSchema,
  setWorkflowHeraldSourceStatusRequestSchema,
  updateWorkflowHeraldSourceConfigRequestSchema,
} from "./schemas/workflow-herald-management";

test("Herald management routes are typed and distinguish source actions", () => {
  expect(
    matchApiRoute(
      WORKFLOW_HERALD_ROUTES.bootstrap,
      "POST",
      "/api/workflows/external-triggers/sources/bootstrap",
    ),
  ).not.toBeNull();
  expect(apiPath(WORKFLOW_HERALD_ROUTES.getSource, { sourceId: "source/1" })).toBe(
    "/api/workflows/external-triggers/sources/source%2F1",
  );
  expect(
    matchApiRoute(
      WORKFLOW_HERALD_ROUTES.updateConfig,
      "PATCH",
      "/api/workflows/external-triggers/sources/source-1/config",
    ),
  ).toEqual({ sourceId: "source-1" });
  expect(
    matchApiRoute(
      WORKFLOW_HERALD_ROUTES.setStatus,
      "POST",
      "/api/workflows/external-triggers/sources/source-1/status",
    ),
  ).toEqual({ sourceId: "source-1" });
  expect(
    matchApiRoute(
      WORKFLOW_HERALD_ROUTES.check,
      "GET",
      "/api/workflows/external-triggers/sources/source-1/check",
    ),
  ).toBeNull();
});

test("Herald mutation schemas reject authority injection and unknown keys", () => {
  const config = {
    expectedSourceRevision: 1,
    dataUrl: "https://herald.example",
    credentialRefSelector: "keychain:herald",
    pinnedServiceInstanceId: "service-1",
    pinnedAudience: "issues",
    pinnedRingRevision: 1,
    pinnedAssertionKeys: [
      { kid: `hak_${"a".repeat(64)}`, keyVersion: 1, publicKey: "A".repeat(43) },
    ],
  };
  expect(
    updateWorkflowHeraldSourceConfigRequestSchema.safeParse({ ...config, ownerEpoch: 2 }).success,
  ).toBe(false);
  expect(
    setWorkflowHeraldSourceStatusRequestSchema.safeParse({
      expectedSourceRevision: 1,
      status: "active",
      fence: "forged",
    }).success,
  ).toBe(false);
  expect(
    bindWorkflowHeraldSourceRequestSchema.safeParse({
      expectedSourceRevision: 1,
      workflowId: "workflow-1",
      workflowVersion: 1,
      triggerId: "trigger-1",
      inputMapping: [{ fieldId: "action", inputId: "input-1", authority: "forged" }],
    }).success,
  ).toBe(false);
  expect(
    bootstrapWorkflowHeraldSourceRequestSchema.safeParse({
      integrationId: "github-codex-accept-e",
      queue: {
        serviceInstanceId: "service-1",
        customerId: "customer-1",
        endpointName: "issues",
        incarnation: "inc-1",
      },
      repositoryId: "123",
      dataUrl: "https://herald.example",
      credentialRefSelector: "keychain:herald",
      pinnedServiceInstanceId: "service-1",
      pinnedAudience: "issues",
      pinnedRingRevision: 1,
      pinnedAssertionKeys: [
        { kid: `hak_${"a".repeat(64)}`, keyVersion: 1, publicKey: "A".repeat(43) },
      ],
      ownerEpoch: 2,
      authorizationBindingDigest: "forged",
    }).success,
  ).toBe(false);
  expect(
    bootstrapWorkflowHeraldSourceRequestSchema.safeParse({
      integrationId: "invalid id",
      queue: {
        serviceInstanceId: "service-1",
        customerId: "customer-1",
        endpointName: "issues",
        incarnation: "inc-1",
      },
      repositoryId: "123",
      dataUrl: "https://herald.example",
      credentialRefSelector: "keychain:herald",
      pinnedServiceInstanceId: "service-1",
      pinnedAudience: "issues",
      pinnedRingRevision: 1,
      pinnedAssertionKeys: [
        { kid: `hak_${"a".repeat(64)}`, keyVersion: 1, publicKey: "A".repeat(43) },
      ],
    }).success,
  ).toBe(false);
});
