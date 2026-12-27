import { describe, expect, test } from "bun:test";
import type {
  IntegrationAuthorizationBindingRecord,
  IntegrationAuthorizationRequestRecord,
} from "@agent-canvas/shared";
import { fulfilledAuthorizationTarget } from "./integration-authorization-model";

const request: IntegrationAuthorizationRequestRecord = {
  id: "request-1",
  setupPlanId: "plan-1",
  requirementIds: ["requirement-1", "requirement-2"],
  requestSurface: "control_form",
  state: "fulfilled",
  expiresAt: "2026-07-19T00:00:00.000Z",
  createdAt: "2026-07-18T00:00:00.000Z",
  updatedAt: "2026-07-18T00:01:00.000Z",
};

function binding(
  requirementId: string,
  state: IntegrationAuthorizationBindingRecord["state"] = "active",
  integrationInstanceId = "instance-1",
): IntegrationAuthorizationBindingRecord {
  return {
    id: `binding-${requirementId}`,
    integrationInstanceId,
    requirementId,
    authorizationProfileId: `profile-${requirementId}`,
    hostId: "host-1",
    state,
    capabilities: ["read"],
    scopes: ["team:1"],
    subject: {},
    createdAt: "2026-07-18T00:01:00.000Z",
    updatedAt: "2026-07-18T00:01:00.000Z",
  };
}

describe("fulfilled authorization recovery", () => {
  test("recovers one active integration from all required bindings", () => {
    expect(
      fulfilledAuthorizationTarget(request, [binding("requirement-1"), binding("requirement-2")]),
    ).toEqual({ instanceId: "instance-1", active: true });
  });

  test("keeps provider verification pending when any binding is pending", () => {
    expect(
      fulfilledAuthorizationTarget(request, [
        binding("requirement-1"),
        binding("requirement-2", "pending_verification"),
      ]),
    ).toEqual({ instanceId: "instance-1", active: false });
  });

  test("rejects incomplete or mixed-instance binding recovery", () => {
    expect(() => fulfilledAuthorizationTarget(request, [binding("requirement-1")])).toThrow(
      "incomplete credential bindings",
    );
    expect(() =>
      fulfilledAuthorizationTarget(request, [
        binding("requirement-1"),
        binding("requirement-2", "active", "instance-2"),
      ]),
    ).toThrow("do not belong to one integration");
  });
});
