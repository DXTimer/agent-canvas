/** Provider telemetry is scoped to a host and configuration directory, never just a native ID. */
export type DiscoveredClaudeSession = {
  id: string;
  hostId: string;
  providerKind: "claude-code";
  configDir: string;
  nativeSessionId?: string;
  backgroundId?: string;
  name?: string;
  cwd?: string;
  /** Provider values are open sets; newer Claude versions may add values. */
  kind?: string;
  status?: string;
  state?: string;
  waitingFor?: string;
  pid?: number;
  startedAt?: number;
  updatedAt?: number;
  statusUpdatedAt?: number;
  version?: string;
  tmux?: string;
  /** True only when PID and the OS process start time match the registry. */
  processVerified: boolean;
  registryObservedAt?: string;
  agentsObservedAt?: string;
  stale: boolean;
  managedSessionId?: string;
  adoption?: { available: boolean; reason?: string };
};

export type ClaudeDiscoverySourceHealth = {
  configDir: string;
  source: "claude-registry" | "claude-agents";
  lastSuccessAt?: string;
  lastAttemptAt?: string;
  /** A bounded diagnostic, never subprocess output or credential content. */
  error?: string;
};

export type ClaudeSessionDiscoverySnapshot = {
  hostId: string;
  observedAt: string;
  sessions: DiscoveredClaudeSession[];
  sources: ClaudeDiscoverySourceHealth[];
};
