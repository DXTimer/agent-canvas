import { describe, expect, test } from "bun:test";
import { codexThreadPolicy, threadConfigFrom } from "./codex-app-server-provider";

describe("Codex runtime policies", () => {
  test("a supervisor session model overrides the provider default", () => {
    expect(threadConfigFrom({ model: "gpt-6-astra" }, { model: "gpt-5.6-luna" }).model).toBe(
      "gpt-5.6-luna",
    );
  });
  test("maps typed modes to sandbox, approval, and reviewer settings", () => {
    expect(codexThreadPolicy("approval-required")).toEqual({
      approvalPolicy: "untrusted",
      approvalsReviewer: "user",
      sandbox: "read-only",
    });
    expect(codexThreadPolicy("auto")).toEqual({
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
      sandbox: "workspace-write",
    });
    expect(codexThreadPolicy("auto-accept-edits")).toEqual({
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandbox: "workspace-write",
    });
    expect(codexThreadPolicy("full-access")).toEqual({
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandbox: "danger-full-access",
    });
  });

  test("explicit modes override instance defaults and network access stays scoped", () => {
    expect(
      threadConfigFrom(
        { approvalPolicy: "never", sandbox: "danger-full-access" },
        { runtimeMode: "auto", networkAccess: true },
      ),
    ).toEqual({
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
      sandbox: "workspace-write",
      config: {
        tools: { update_plan: { enabled: true } },
        features: { default_mode_request_user_input: true },
        sandbox_workspace_write: { network_access: true },
      },
    });
  });
});
