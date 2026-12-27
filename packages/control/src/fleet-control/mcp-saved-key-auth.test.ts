import { expect, test } from "bun:test";
import type { LibraryMcpDefinition } from "@agent-canvas/shared";
import {
  isLinearMcpUrl,
  linearSavedKeyRequest,
  mcpBearerReference,
  mcpSavedKeyPatch,
} from "./mcp-saved-key-auth";

const reference = {
  connection: "default",
  projectId: "tools",
  environment: "prod",
  path: "/",
  key: "LINEAR_API_KEY",
};
const definition = {
  name: "linear-server",
  desc: "Imported Linear",
  transport: "http",
  url: "https://mcp.linear.app/mcp",
  args: [],
  templates: {
    claude: JSON.stringify({
      type: "http",
      url: "https://mcp.linear.app/mcp",
      env: { LINEAR_API_KEY: "{{agent-canvas-secret:claude%3Aenv%3ALINEAR_API_KEY}}" },
      headers: { "X-Region": "{{agent-canvas-secret:region}}" },
    }),
  },
  secretReferences: { region: { ...reference, key: "REGION" } },
  installCommand: "keep-install",
} as unknown as LibraryMcpDefinition;

test("choosing a saved Linear key constructs its bearer header and also binds the imported env slot", () => {
  const request = linearSavedKeyRequest(definition, reference);
  expect(request.headers).toEqual({
    "X-Region": "{{agent-canvas-secret:region}}",
    Authorization: "Bearer {{agent-canvas-secret:header%3AAuthorization}}",
  });
  expect(request.secretReferences).toEqual({
    region: definition.secretReferences!.region,
    "header:Authorization": reference,
    "claude:env:LINEAR_API_KEY": reference,
  });
  expect(request.env).toEqual({
    LINEAR_API_KEY: "{{agent-canvas-secret:claude%3Aenv%3ALINEAR_API_KEY}}",
  });
  expect(request.desc).toBe("Imported Linear");
  expect(request.installCommand).toBe("keep-install");
});

test("changing the saved key replaces all casing variants of Authorization and preserves unrelated fields", () => {
  const patch = mcpSavedKeyPatch(
    {
      mcpHeaders: "authorization=old\nX-Region={{agent-canvas-secret:region}}",
      mcpEnv: "",
      mcpSecretReferences: {},
    },
    reference,
  );
  expect(patch.mcpHeaders).toBe(
    "X-Region={{agent-canvas-secret:region}}\nAuthorization=Bearer {{agent-canvas-secret:header%3AAuthorization}}",
  );
  expect(mcpBearerReference(patch.mcpHeaders, patch.mcpSecretReferences)).toEqual(reference);
  expect(mcpSavedKeyPatch({ ...patch, mcpEnv: "" }).mcpHeaders).toBe(
    "X-Region={{agent-canvas-secret:region}}",
  );
});

test("the Linear recipe never guesses an unknown provider's authentication or discards unsupported templates", () => {
  expect(isLinearMcpUrl("https://mcp.linear.app.attacker.example/mcp")).toBe(false);
  expect(isLinearMcpUrl("https://mcp.linear.app:8443/mcp")).toBe(false);
  expect(() =>
    linearSavedKeyRequest({ ...definition, url: "https://custom.example/mcp" }, reference),
  ).toThrow("only available for Linear");
  expect(() => linearSavedKeyRequest({ ...definition, templates: {} }, reference)).toThrow(
    "advanced editor",
  );
  expect(() =>
    linearSavedKeyRequest(
      { ...definition, templates: { claude: JSON.stringify({ headers: { Custom: "one\ntwo" } }) } },
      reference,
    ),
  ).toThrow("multiline");
});
