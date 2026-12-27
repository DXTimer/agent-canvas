import type { LibraryMcpSecretRequirement, SecretReference } from "@agent-canvas/shared";
import { httpError } from "../http";
import { validateSecretReference } from "../secrets/infisical-host-runtime";
import type { McpServerConfig } from "./mcp-config";

const PLACEHOLDER_PREFIX = "agent-canvas-secret:";
function isSensitiveKey(key: string) {
  const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
  return ["apikey", "token", "secret", "password", "credential", "authorization"].some((term) =>
    normalized.includes(term),
  );
}

export type McpSecretBindings = Record<string, string>;

const placeholderPattern = /\{\{agent-canvas-secret:([^{}]+)}}/g;

function substituteSlots(value: string, replace: (slot: string, placeholder: string) => string) {
  return value.replace(placeholderPattern, (placeholder, encoded: string) => {
    let slot: string;
    try {
      slot = decodeURIComponent(encoded);
    } catch {
      throw httpError(400, "MCP template contains an invalid secret placeholder.");
    }
    if (!slot || ["__proto__", "constructor", "prototype"].includes(slot)) {
      throw httpError(400, "MCP template contains an invalid secret slot.");
    }
    return replace(slot, placeholder);
  });
}

export function validateMcpSecretReferences(value: unknown): Record<string, SecretReference> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw httpError(400, "MCP secret references must be an object.");
  }
  return Object.fromEntries(
    Object.entries(value).map(([slot, reference]) => {
      if (!slot || slot.length > 1024 || ["__proto__", "constructor", "prototype"].includes(slot)) {
        throw httpError(400, "Invalid MCP secret slot.");
      }
      return [slot, validateSecretReference(reference)];
    }),
  );
}

export function mcpSecretPlaceholder(slotId: string) {
  return `{{${PLACEHOLDER_PREFIX}${encodeURIComponent(slotId)}}}`;
}

export function remapMcpSecretSlots(
  template: McpServerConfig,
  requirements: LibraryMcpSecretRequirement[],
  values: McpSecretBindings,
  remap: (slotId: string) => string,
) {
  const slotMap = new Map(
    requirements.map((requirement) => [requirement.id, remap(requirement.id)]),
  );
  function visit(value: unknown): unknown {
    if (typeof value === "string") {
      return substituteSlots(value, (slot, placeholder) =>
        slotMap.has(slot) ? mcpSecretPlaceholder(slotMap.get(slot)!) : placeholder,
      );
    }
    if (Array.isArray(value)) return value.map(visit);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, child]) => [key, visit(child)]),
    );
  }
  return {
    template: visit(structuredClone(template)) as McpServerConfig,
    requirements: requirements.map((requirement) => ({
      ...requirement,
      id: slotMap.get(requirement.id)!,
    })),
    values: Object.fromEntries(
      Object.entries(values).map(([slot, value]) => [slotMap.get(slot) ?? slot, value]),
    ),
  };
}

function slotId(kind: LibraryMcpSecretRequirement["kind"], key: string) {
  return `${kind}:${key}`;
}

function shouldExtractConfigValue(path: string[], key: string) {
  if (path[0] === "env" || path[0] === "headers") return false;
  const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
  if (normalized.endsWith("envvar") || normalized === "envhttpheaders") return false;
  return isSensitiveKey(key);
}

function urlContainsCredential(value: string) {
  try {
    const url = new URL(value);
    return (
      Boolean(url.username || url.password) || [...url.searchParams.keys()].some(isSensitiveKey)
    );
  } catch {
    return false;
  }
}

function isHeaderFlag(value: string) {
  return ["--header", "--headers", "--http-header"].includes(value.toLowerCase()) || value === "-H";
}

function inlineHeaderFlag(value: string) {
  return /^(?:--headers?|--http-header)=/i.test(value) || /^-H.+/.test(value);
}

/**
 * Convert credential-bearing config into a portable template. Direct env/header
 * values and conventionally sensitive config fields become named slots.
 */
export function portableizeMcpConfig(config: McpServerConfig) {
  const values: McpSecretBindings = {};
  const requirements = new Map<string, LibraryMcpSecretRequirement>();

  function extract(kind: LibraryMcpSecretRequirement["kind"], key: string, value: string) {
    let hasSlots = false;
    substituteSlots(value, (id, placeholder) => {
      hasSlots = true;
      requirements.set(id, { id, kind, key });
      return placeholder;
    });
    if (hasSlots) return value;
    const id = slotId(kind, key);
    requirements.set(id, { id, kind, key });
    values[id] = value;
    return mcpSecretPlaceholder(id);
  }

  function visit(value: unknown, path: string[]): unknown {
    if (typeof value === "string") {
      return substituteSlots(value, (id, placeholder) => {
        requirements.set(id, { id, kind: "config", key: path.join(".") });
        return placeholder;
      });
    }
    if (Array.isArray(value))
      return value.map((item, index) => visit(item, [...path, String(index)]));
    if (!value || typeof value !== "object") return value;
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (typeof child === "string" && path.length === 1 && path[0] === "env") {
        result[key] = extract("env", key, child);
      } else if (typeof child === "string" && path.length === 1 && path[0] === "headers") {
        result[key] = extract("header", key, child);
      } else if (typeof child === "string" && shouldExtractConfigValue(path, key)) {
        const configPath = [...path, key].join(".");
        result[key] = extract("config", configPath, child);
      } else if (typeof child === "string" && key === "url" && urlContainsCredential(child)) {
        result[key] = extract("config", [...path, key].join("."), child);
      } else if (key === "args" && Array.isArray(child)) {
        result[key] = child.map((argument, index) => {
          if (typeof argument !== "string") return visit(argument, [...path, key, String(index)]);
          const previous =
            index > 0 && typeof child[index - 1] === "string" ? child[index - 1] : "";
          const inlineKey = argument.match(/^--?([^=]+)=/)?.[1] ?? "";
          if (
            isSensitiveKey(inlineKey) ||
            isSensitiveKey(previous) ||
            isHeaderFlag(previous) ||
            inlineHeaderFlag(argument)
          ) {
            return extract("config", [...path, key, String(index)].join("."), argument);
          }
          return visit(argument, [...path, key, String(index)]);
        });
      } else {
        result[key] = visit(child, [...path, key]);
      }
    }
    return result;
  }

  const template = visit(structuredClone(config), []) as McpServerConfig;
  return {
    template,
    values,
    requirements: [...requirements.values()].sort((left, right) => left.id.localeCompare(right.id)),
  };
}

export function materializeMcpConfig(
  template: McpServerConfig,
  bindings: McpSecretBindings,
): McpServerConfig {
  const missing = new Set<string>();
  function visit(value: unknown): unknown {
    if (typeof value === "string") {
      // String.replace evaluates matches in the original template only. Secret
      // contents, including dollar signs or another placeholder, stay literal.
      return substituteSlots(value, (slot, placeholder) => {
        if (!Object.hasOwn(bindings, slot)) {
          missing.add(slot);
          return placeholder;
        }
        return bindings[slot];
      });
    }
    if (Array.isArray(value)) return value.map(visit);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, child]) => [key, visit(child)]),
    );
  }
  const resolved = visit(structuredClone(template)) as McpServerConfig;
  if (
    Object.keys(resolved.env ?? {}).some((key) =>
      /^INFISICAL_(?:TOKEN|ACCESS_TOKEN|CLIENT_ID|CLIENT_SECRET|UNIVERSAL_AUTH_.*)$/.test(key),
    )
  ) {
    throw httpError(
      400,
      "Infisical bootstrap credentials and resolver tokens cannot be forwarded into MCP processes.",
    );
  }
  if (missing.size) {
    throw httpError(
      409,
      `MCP is missing Infisical secret references or values: ${[...missing].join(", ")}`,
    );
  }
  return resolved;
}

export function missingMcpSecretBindings(
  requirements: LibraryMcpSecretRequirement[],
  bindings: Record<string, unknown>,
) {
  return requirements
    .filter((requirement) => !Object.hasOwn(bindings, requirement.id))
    .map((requirement) => requirement.id);
}

export function assertPortableMcpConfig(config: McpServerConfig) {
  const { template, values } = portableizeMcpConfig(config);
  if (Object.keys(values).length) {
    throw httpError(400, "Portable MCP payload contains literal secret values.");
  }
  return template;
}
