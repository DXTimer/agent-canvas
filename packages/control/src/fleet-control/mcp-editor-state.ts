import type { LibraryMcpDefinitionRequest } from "@agent-canvas/shared";
import type { Mcp } from "../data/library";
import type { State } from "./types";

export function createMcpEditorState(mcpDeployProjectId: string): Partial<State> {
  return {
    mcpEditorOpen: true,
    mcpEditorMode: "create",
    mcpEditingId: "",
    mcpName: "",
    mcpScope: "global",
    mcpHarnessClaude: true,
    mcpHarnessCodex: true,
    mcpTransport: "stdio",
    mcpCommand: "",
    mcpUrl: "",
    mcpArgs: "",
    mcpEnv: "",
    mcpHeaders: "",
    mcpSecretReferences: {},
    mcpDefinitionOriginal: null,
    mcpTemplateError: "",
    mcpTemplateReplace: false,
    mcpProjectPath: "",
    mcpDeployProjectId,
    mcpDeleteConfirm: false,
    mcpError: "",
  };
}

export function editMcpEditorState(mcp: Mcp, mcpDeployProjectId: string): Partial<State> {
  const definition = mcp.definition;
  let config: { env?: Record<string, string>; headers?: Record<string, string> } = {};
  let mcpTemplateError = "";
  try {
    config = JSON.parse(definition.templates?.claude ?? "");
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error();
  } catch {
    mcpTemplateError =
      "Its settings were written in a way this form can't show. Secrets can still be set on the server's page.";
  }
  const lines = (values: Record<string, string> = {}) =>
    Object.entries(values)
      .map(([key, value]) => `${key}=${value}`)
      .join("\n");
  if (Object.values({ ...config.env, ...config.headers }).some((value) => /[\r\n]/.test(value)))
    mcpTemplateError =
      "Some values span several lines, which this form can't show. Secrets can still be set on the server's page.";
  return {
    mcpEditorOpen: true,
    mcpEditorMode: "edit",
    mcpEditingId: mcp.id,
    mcpName: definition.name,
    mcpScope: "global",
    mcpHarnessClaude: true,
    mcpHarnessCodex: true,
    mcpTransport: definition.transport,
    mcpCommand: definition.command ?? "",
    mcpUrl: definition.url ?? "",
    mcpArgs: (definition.args ?? []).join("\n"),
    mcpEnv: lines(config.env),
    mcpHeaders: lines(config.headers),
    mcpSecretReferences: { ...definition.secretReferences },
    mcpDefinitionOriginal: definition,
    mcpTemplateError,
    mcpTemplateReplace: false,
    mcpProjectPath: "",
    mcpDeployProjectId,
    mcpDeleteConfirm: false,
    mcpError: "",
  };
}

export function mcpDefinitionRequestFromState(state: State): LibraryMcpDefinitionRequest {
  if (state.mcpTemplateError && !state.mcpTemplateReplace)
    throw new Error(
      `${state.mcpTemplateError} Tick "Replace its settings with what's below" to save the form instead.`,
    );
  const env: Record<string, string> = {};
  for (const rawLine of state.mcpEnv.split(/\r?\n/)) {
    const line = rawLine;
    if (!line.trim()) continue;
    const eq = line.indexOf("=");
    const key = (eq >= 0 ? line.slice(0, eq) : line).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`Invalid env key: ${key}`);
    env[key] = eq >= 0 ? line.slice(eq + 1) : "";
  }
  const headers = Object.fromEntries(
    (state.mcpHeaders ?? "")
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => {
        const eq = line.indexOf("=");
        const key = line.slice(0, eq).trim();
        if (eq < 1 || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key))
          throw new Error("Invalid HTTP header name.");
        return [key, line.slice(eq + 1)];
      }),
  );
  const templates = JSON.stringify([state.mcpCommand, state.mcpUrl, state.mcpArgs, env, headers]);
  const activeSlots = new Set(
    [...templates.matchAll(/\{\{agent-canvas-secret:([^{}]+)}}/g)].map((match) => {
      try {
        return decodeURIComponent(match[1]!);
      } catch {
        return "";
      }
    }),
  );
  return {
    name: state.mcpName.trim(),
    transport: state.mcpTransport,
    command: state.mcpCommand.trim() || undefined,
    url: state.mcpUrl.trim() || undefined,
    args: state.mcpArgs
      .split(/\r?\n/)
      .map((arg) => arg.trim())
      .filter(Boolean),
    env,
    headers,
    desc: state.mcpDefinitionOriginal?.desc,
    installCommand: state.mcpDefinitionOriginal?.installCommand,
    secretReferences: Object.fromEntries(
      Object.entries(state.mcpSecretReferences ?? {}).filter(([slot]) => activeSlots.has(slot)),
    ),
  };
}

export function validateMcpDefinitionRequest(request: LibraryMcpDefinitionRequest) {
  if (!request.name) throw new Error("Name is required.");
  if (request.transport === "stdio" && !request.command) throw new Error("Command is required.");
  if (request.transport !== "stdio" && !request.url) throw new Error("URL is required.");
}
