import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { httpError } from "../http";
import { codexMcpBlock, removeCodexMcpSection } from "./codex-mcp-toml";
import { discoverCodexMcpFile, type McpServerConfig } from "./mcp-config";

function readTextIfExists(path: string) {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function atomicValidatedWrite(path: string, content: string, validate: (content: string) => void) {
  const previous = readTextIfExists(path);
  const backup = `${path}.agent-canvas-backup-${Date.now()}`;
  mkdirSync(dirname(path), { recursive: true });
  if (previous) writeFileSync(backup, previous);
  writeFileSync(path, content);
  try {
    validate(content);
  } catch (error) {
    writeFileSync(path, previous);
    throw error;
  }
}

export function removeClaudeMcpServer(path: string, name: string, projectPath?: string) {
  const existing = readTextIfExists(path);
  if (!existing.trim()) return false;
  const json = JSON.parse(existing);
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    throw httpError(400, `${path} is not a JSON object.`);
  }
  const root = projectPath ? json.projects?.[projectPath] : json;
  if (!root || typeof root !== "object" || Array.isArray(root)) return false;
  if (!root.mcpServers || !(name in root.mcpServers)) return false;
  delete root.mcpServers[name];
  atomicValidatedWrite(path, `${JSON.stringify(json, null, 2)}\n`, (content) =>
    JSON.parse(content),
  );
  return true;
}

export function removeCodexMcpServer(path: string, name: string) {
  const existing = readTextIfExists(path);
  const next = removeCodexMcpSection(existing, name).trimEnd();
  if (next === existing.trimEnd()) return false;
  atomicValidatedWrite(path, next ? `${next}\n` : "", () => {
    discoverCodexMcpFile(path, "global");
  });
  return true;
}

export function writeClaudeMcpEntry(
  path: string,
  name: string,
  config: McpServerConfig,
  projectPath?: string,
) {
  const existing = readTextIfExists(path);
  const json = existing.trim() ? JSON.parse(existing) : {};
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    throw httpError(400, `${path} is not a JSON object.`);
  }
  const root = projectPath ? ((json.projects ??= {})[projectPath] ??= {}) : json;
  if (!root || typeof root !== "object" || Array.isArray(root)) {
    throw httpError(400, `${path} has an invalid project config.`);
  }
  root.mcpServers = { ...(root.mcpServers ?? {}), [name]: config };
  const next = `${JSON.stringify(json, null, 2)}\n`;
  atomicValidatedWrite(path, next, (content) => JSON.parse(content));
}

export function writeCodexMcpEntry(path: string, name: string, config: McpServerConfig) {
  const withoutExisting = removeCodexMcpSection(readTextIfExists(path), name).trimEnd();
  const next = `${withoutExisting ? `${withoutExisting}\n\n` : ""}${codexMcpBlock(name, config)}`;
  atomicValidatedWrite(path, next, () => {
    discoverCodexMcpFile(path, "global");
  });
}
