import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ProviderRequestControls } from "./ProviderRequestControls";

test("retained providers show request-scoped approval controls", () => {
  const markup = renderToStaticMarkup(
    <ProviderRequestControls
      request={{
        target: {
          hostId: "host",
          sessionId: "worker",
          providerInstanceId: "acp-worker",
          token: "request-version",
        },
        transport: "claude-sdk",
        event: {
          type: "approval_request",
          sessionId: "worker",
          providerInstanceId: "acp-worker",
          providerKind: "claude-code",
          timestamp: "2026-09-14",
          requestId: "permission-1",
          tool: "Write file",
          detail: {
            options: [
              { optionId: "always", kind: "allow_always", name: "Always allow" },
              { optionId: "deny", kind: "reject_once", name: "Reject once" },
            ],
          },
        },
      }}
      onRespond={async () => false}
    />,
  );
  expect(markup).toContain("Approve");
  expect(markup).not.toContain("Approve always");
  expect(markup).toContain("No persistent approval rule");
});
