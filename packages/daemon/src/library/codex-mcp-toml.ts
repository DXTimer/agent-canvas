import type { McpServerConfig } from "./mcp-config";

export function parseTomlString(value: string) {
  const match = value.trim().match(/^"((?:\\"|[^"])*)"$/);
  return match ? match[1].replace(/\\"/g, '"') : undefined;
}

export function parseTomlStringArray(value: string) {
  const trimmed = value.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return undefined;
  return [...trimmed.matchAll(/"((?:\\"|[^"])*)"/g)].map((match) => match[1].replace(/\\"/g, '"'));
}

export function parseTomlInlineEnv(value: string) {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  const env: Record<string, string> = {};
  for (const part of trimmed.slice(1, -1).split(",")) {
    const match = part.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"((?:\\"|[^"])*)"\s*$/);
    if (match) env[match[1]] = match[2].replace(/\\"/g, '"');
  }
  return env;
}

export function parseTomlBoolean(value: string) {
  const trimmed = value.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  return undefined;
}

function tomlString(value: string) {
  return `"${value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")}"`;
}

function tomlKey(value: string) {
  return /^[A-Za-z0-9_-]+$/.test(value) ? value : tomlString(value);
}

function tomlScalar(value: unknown): string | undefined {
  if (typeof value === "string") return tomlString(value);
  if (typeof value === "boolean") return String(value);
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function tomlValue(value: unknown): string | undefined {
  const scalar = tomlScalar(value);
  if (scalar !== undefined) return scalar;
  if (Array.isArray(value)) {
    const entries = value.map(tomlScalar);
    if (entries.some((entry) => entry === undefined)) return undefined;
    return `[${entries.join(", ")}]`;
  }
  return undefined;
}

function isTable(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function appendTable(lines: string[], prefix: string, key: string, value: Record<string, unknown>) {
  lines.push("", `[${prefix}.${tomlKey(key)}]`);
  const nested: Array<[string, Record<string, unknown>]> = [];
  for (const [field, fieldValue] of Object.entries(value).sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    if (isTable(fieldValue)) nested.push([field, fieldValue]);
    else {
      const serialized = tomlValue(fieldValue);
      if (serialized === undefined) {
        throw new Error(`Unsupported Codex MCP TOML value: ${key}.${field}`);
      }
      lines.push(`${tomlKey(field)} = ${serialized}`);
    }
  }
  for (const [field, fieldValue] of nested) {
    appendTable(lines, `${prefix}.${tomlKey(key)}`, field, fieldValue);
  }
}

export function codexMcpBlock(name: string, config: McpServerConfig) {
  const prefix = `mcp_servers.${tomlString(name)}`;
  const lines = [`[${prefix}]`];
  const nested: Array<[string, Record<string, unknown>]> = [];
  const normalized = {
    ...config,
    ...(config.headers ? { http_headers: config.headers } : {}),
  } as Record<string, unknown>;
  delete normalized.headers;
  // Claude transport hints are not Codex configuration keys; URL/command carries the transport.
  delete normalized.type;
  delete normalized.transport;
  // Codex treats URL-backed servers as streamable HTTP and rejects stdio-only
  // keys even when they are empty. Portable definitions can retain normalized
  // `args: []`/`env: {}` metadata, so remove those keys at the adapter boundary.
  if (typeof normalized.url === "string" && normalized.url) {
    delete normalized.command;
    delete normalized.args;
    delete normalized.env;
  }
  for (const [key, value] of Object.entries(normalized).sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    if (value === undefined) continue;
    if (isTable(value)) nested.push([key, value]);
    else {
      const serialized = tomlValue(value);
      if (serialized === undefined) throw new Error(`Unsupported Codex MCP TOML value: ${key}`);
      lines.push(`${tomlKey(key)} = ${serialized}`);
    }
  }
  for (const [key, value] of nested) appendTable(lines, prefix, key, value);
  return `${lines.join("\n")}\n`;
}

export function removeCodexMcpSection(content: string, name: string) {
  const lines = content.split(/\r?\n/);
  const out: string[] = [];
  let skipping = false;
  for (const line of lines) {
    const header = line.match(
      /^\s*\[mcp_servers\.(?:"([^"]+)"|([A-Za-z0-9_-]+))(?:\.[A-Za-z_][A-Za-z0-9_]*)?]\s*$/,
    );
    if (header) {
      skipping = (header[1] || header[2]) === name;
      if (skipping) continue;
    } else if (skipping && /^\s*\[/.test(line)) {
      skipping = false;
    }
    if (!skipping) out.push(line);
  }
  return out.join("\n").replace(/\n{3,}$/g, "\n\n");
}
