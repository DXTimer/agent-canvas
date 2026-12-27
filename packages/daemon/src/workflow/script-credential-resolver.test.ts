import { expect, test } from "bun:test";
import type { IntegrationAuthorizationBindingRecord } from "@agent-canvas/shared";
import { createWorkflowScriptCredentialResolver } from "./script-credential-resolver";

const reference = {
  integrationId: "integration",
  bindingId: "binding",
  field: "token",
  environmentVariable: "TOKEN",
};

for (const change of ["revoke", "rotate", "expire"] as const) {
  test(`credential lookup cannot outlive binding ${change}`, async () => {
    let binding: IntegrationAuthorizationBindingRecord = {
      id: "binding",
      integrationInstanceId: "integration",
      hostId: "host",
      state: "active",
      requirementId: "requirement",
      authorizationProfileId: "token",
      capabilities: [],
      scopes: [],
      subject: {},
      createdAt: "2026-09-23T00:00:00Z",
      updatedAt: "2026-09-23T00:00:00Z",
    };
    let release!: (fields: Record<string, string>) => void;
    const secret = new Promise<Record<string, string>>((resolve) => {
      release = resolve;
    });
    const resolveCredential = createWorkflowScriptCredentialResolver({
      bindings: { getBinding: () => binding, readBindingSecret: () => secret },
      hostId: "host",
      now: () => "2026-09-23T00:01:00Z",
    });
    const pending = resolveCredential(reference);
    binding = {
      ...binding,
      ...(change === "revoke"
        ? { state: "revoked" }
        : change === "rotate"
          ? { updatedAt: "2026-09-23T00:00:01Z" }
          : { expiresAt: "2026-09-23T00:00:30Z" }),
    };
    release({ token: "old-token" });
    await expect(pending).rejects.toThrow(
      change === "rotate" ? "changed during lookup" : "unavailable",
    );
  });
}
