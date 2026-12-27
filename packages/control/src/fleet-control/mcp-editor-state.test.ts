import { expect, test } from "bun:test";
import type { Mcp } from "../data/library";
import type { State } from "./types";
import {
  createMcpEditorState,
  editMcpEditorState,
  mcpDefinitionRequestFromState,
} from "./mcp-editor-state";

test("MCP editing round-trips template strings, header prefixes, references and descriptive fields", () => {
  const reference = {
    connection: "default",
    projectId: "project",
    environment: "dev",
    path: "/",
    key: "KEY",
  };
  const definition = {
    name: "test",
    transport: "http",
    url: "https://example.test",
    args: [],
    env: ["KEY"],
    headers: ["Authorization"],
    desc: "Keep description",
    installCommand: "keep-install",
    secretReferences: { token: reference },
    templates: {
      claude: JSON.stringify({
        env: { KEY: "{{agent-canvas-secret:token}} " },
        headers: { Authorization: "Bearer {{agent-canvas-secret:token}}" },
      }),
    },
  };
  const state = editMcpEditorState({ id: "test", definition } as unknown as Mcp, "") as State;
  const request = mcpDefinitionRequestFromState(state);
  expect(request.env).toEqual({ KEY: "{{agent-canvas-secret:token}} " });
  expect(request.headers).toEqual({ Authorization: "Bearer {{agent-canvas-secret:token}}" });
  expect(request.secretReferences).toEqual({ token: reference });
  expect(request.desc).toBe("Keep description");
  expect(request.installCommand).toBe("keep-install");
});
test("new MCPs save chosen key locations immediately and drop bindings for removed fields", () => {
  const reference = {
    connection: "default",
    projectId: "project",
    environment: "prod",
    path: "/",
    key: "LINEAR_API_KEY",
  };
  const state = {
    ...createMcpEditorState(""),
    mcpName: "linear",
    mcpTransport: "http",
    mcpUrl: "https://mcp.linear.app/mcp",
    mcpHeaders: "Authorization=Bearer {{agent-canvas-secret:header%3AAuthorization}}",
    mcpSecretReferences: { "header:Authorization": reference, removed: reference },
  } as State;
  expect(mcpDefinitionRequestFromState(state).secretReferences).toEqual({
    "header:Authorization": reference,
  });
  expect(mcpDefinitionRequestFromState({ ...state, mcpHeaders: "" }).secretReferences).toEqual({});
});

test("unrepresentable templates cannot silently become empty credentials", () => {
  const state = editMcpEditorState(
    {
      id: "test",
      definition: {
        name: "test",
        transport: "stdio",
        command: "echo",
        env: ["KEY"],
        templates: { codex: "command = 'echo'" },
      },
    } as Mcp,
    "",
  ) as State;
  expect(() => mcpDefinitionRequestFromState(state)).toThrow("can't show");
  // Only an explicit choice replaces them with the form's values.
  expect(mcpDefinitionRequestFromState({ ...state, mcpTemplateReplace: true })).toMatchObject({
    name: "test",
    env: {},
  });
});
