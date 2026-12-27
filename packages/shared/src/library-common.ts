export type AgentHarness = "claude" | "codex" | "gemini" | "cursor";
export type LibrarySource = "github" | "local" | "marketplace";
export type LibrarySkillVariantSource = LibrarySource | "managed" | "cloud" | "registry";
export type McpTransport = "stdio" | "http" | "sse";
export type NodeSyncState = "synced" | "drift" | "missing";

export type LibraryNodeState = {
  state: NodeSyncState;
  ver?: string;
};

export type LibraryMachineStatus = "live" | "flaky" | "offline" | "new";

export type LibraryMachine = {
  id: string;
  status: LibraryMachineStatus;
};

export type LibrarySkillVersion = {
  ver: string;
  pass: number | null;
};

export type LibraryUpdate = {
  ver: string;
  note: string;
  age: string;
};
