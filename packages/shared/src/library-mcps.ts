import type {
  AgentHarness,
  LibraryNodeState,
  LibrarySource,
  LibraryUpdate,
  McpTransport,
} from "./library-common";
import type { SecretReference } from "./secret-environments";

export type LibraryMcp = {
  id: string;
  name: string;
  desc: string;
  transport: McpTransport;
  source: LibrarySource;
  repo: string | null;
  scope: "global" | "project";
  version: string;
  harnesses: AgentHarness[];
  tools: number;
  env: string[];
  update: LibraryUpdate | null;
  plugin: string | null;
  runningIn: number;
  needsRestart: boolean;
  nodes: Record<string, LibraryNodeState>;
  status: "registry_only" | "active" | "disabled" | "yanked" | "drift" | "invalid";
  definition: LibraryMcpDefinition;
  activations: LibraryMcpActivation[];
  variants: LibraryMcpVariant[];
  /** Hosts whose local registry contains the private definition required to materialize it. */
  definitionHostIds?: string[];
  /** Reference completeness only; authorization is verified during local preparation. */
  readiness?: Record<string, LibraryMcpHostReadiness>;
};

export type LibraryMcpSecretRequirement = {
  /** Stable slot identifier mapped to a portable Infisical reference. */
  id: string;
  kind: "env" | "header" | "config";
  /** Human-readable env key, header name, or config path. */
  key: string;
};

export type LibraryMcpHostReadiness = {
  state: "ready" | "references_configured" | "missing_secrets";
  missing: string[];
};

export type LibraryMcpDefinition = {
  id: string;
  name: string;
  desc: string;
  transport: McpTransport;
  source: LibrarySource | "discovered";
  repo: string | null;
  version: string;
  command?: string;
  args: string[];
  url?: string;
  env: string[];
  headers: string[];
  /** Credential-free serialized configurations that can move between hosts. */
  templates?: Partial<Record<AgentHarness, string>>;
  secretRequirements?: LibraryMcpSecretRequirement[];
  /** Portable references, never secret values or host bootstrap credentials. */
  secretReferences?: Record<string, SecretReference>;
  installCommand?: string;
  discoveredFrom: string[];
  createdAt: string;
  updatedAt: string;
};

export type LibraryMcpActivationStatus = "active" | "disabled" | "yanked" | "drift" | "invalid";

export type LibraryMcpActivation = {
  id: string;
  definitionId: string;
  name: string;
  harness: AgentHarness;
  scope: "global" | "project";
  hostId: string;
  contextId?: string;
  path: string;
  projectPath?: string;
  transport: McpTransport;
  enabled: boolean;
  status: LibraryMcpActivationStatus;
  hash: string;
  env: string[];
  headers: string[];
  command?: string;
  args: string[];
  url?: string;
  /** Private daemon storage only. Fleet snapshots always omit this field. */
  rawConfig?: string;
  lastError?: string;
  createdAt: string;
  lastSeenAt: string;
};

export type LibraryMcpVariant = {
  id: string;
  mcpId: string;
  name: string;
  harness: AgentHarness;
  scope: "global" | "project";
  hostId: string;
  contextId?: string;
  path: string;
  projectPath?: string;
  transport: McpTransport;
  version: string;
  hash: string;
  env: string[];
  command?: string;
  args: string[];
  url?: string;
  createdAt: string;
  lastSeenAt: string;
};
