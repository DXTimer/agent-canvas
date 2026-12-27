import type {
  LibraryMcpDefinition,
  LibraryMcpDefinitionRequest,
  SecretReference,
} from "@agent-canvas/shared";
import {
  parseKeyValueLines,
  secretPlaceholder,
  secretValueParts,
} from "../dialogs/mcp-key-value-rows";

export function isLinearMcpUrl(value: string) {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.hostname === "mcp.linear.app" &&
      !url.port &&
      !url.username &&
      !url.password &&
      ["/mcp", "/mcp/readonly", "/sse"].includes(url.pathname.replace(/\/$/, ""))
    );
  } catch {
    return false;
  }
}

export function mcpBearerReference(headers: string, references: Record<string, SecretReference>) {
  const row = parseKeyValueLines(headers).find(
    (item) => item.key.toLowerCase() === "authorization",
  );
  const parts = row && secretValueParts(row.value);
  return parts && parts.prefix.trim().toLowerCase() === "bearer"
    ? references[parts.slot]
    : undefined;
}

/** A saved-key choice owns protocol formatting; the user never assembles a header. */
export function mcpSavedKeyPatch(
  state: {
    mcpHeaders: string;
    mcpEnv: string;
    mcpSecretReferences: Record<string, SecretReference>;
  },
  reference?: SecretReference,
) {
  const rows = parseKeyValueLines(state.mcpHeaders).filter(
    (row) => row.key.toLowerCase() !== "authorization",
  );
  const secretReferences = { ...state.mcpSecretReferences };
  const slot = "header:Authorization";
  if (reference) {
    rows.push({
      key: "Authorization",
      value: `Bearer ${secretPlaceholder("header", "Authorization")}`,
      secret: true,
    });
    secretReferences[slot] = reference;
    // Imported HTTP definitions may also declare this key in env. Keep that
    // binding complete when the same named key is chosen for authentication.
    for (const row of parseKeyValueLines(state.mcpEnv)) {
      const parts = secretValueParts(row.value);
      if (row.key === reference.key && parts) secretReferences[parts.slot] = reference;
    }
  } else delete secretReferences[slot];
  return {
    mcpHeaders: rows.map((row) => `${row.key}=${row.value}`).join("\n"),
    mcpSecretReferences: secretReferences,
  };
}

export function linearSavedKeyRequest(
  definition: LibraryMcpDefinition,
  reference: SecretReference,
): LibraryMcpDefinitionRequest {
  if (!isLinearMcpUrl(definition.url ?? ""))
    throw new Error("This authentication setup is only available for Linear's official MCP.");
  let config: { env?: Record<string, string>; headers?: Record<string, string> };
  try {
    config = JSON.parse(definition.templates?.claude ?? "");
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error();
  } catch {
    throw new Error(
      "This server's custom configuration needs the advanced editor before authentication can be changed.",
    );
  }
  const lines = (values: Record<string, string> = {}) =>
    Object.entries(values)
      .map(([key, value]) => `${key}=${value}`)
      .join("\n");
  if (
    Object.values({ ...config.env, ...config.headers }).some(
      (value) => typeof value !== "string" || /[\r\n]/.test(value),
    )
  )
    throw new Error(
      "This server has custom multiline settings. Use the advanced editor to preserve them.",
    );
  const patch = mcpSavedKeyPatch(
    {
      mcpHeaders: lines(config.headers),
      mcpEnv: lines(config.env),
      mcpSecretReferences: definition.secretReferences ?? {},
    },
    reference,
  );
  const headers = Object.fromEntries(
    parseKeyValueLines(patch.mcpHeaders).map((row) => [row.key, row.value]),
  );
  const slots = new Set(
    [
      ...JSON.stringify([
        definition.command,
        definition.url,
        definition.args,
        config.env,
        headers,
      ]).matchAll(/\{\{agent-canvas-secret:([^{}]+)}}/g),
    ].map((match) => decodeURIComponent(match[1]!)),
  );
  return {
    name: definition.name,
    desc: definition.desc,
    transport: definition.transport,
    command: definition.command,
    args: definition.args,
    url: definition.url,
    env: config.env,
    headers,
    secretReferences: Object.fromEntries(
      Object.entries(patch.mcpSecretReferences).filter(([slot]) => slots.has(slot)),
    ),
    installCommand: definition.installCommand,
  };
}
