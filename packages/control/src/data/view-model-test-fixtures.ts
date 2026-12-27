import type {
  AttentionItemRecord,
  FilesystemContextRecord,
  HostRecord,
  NormalizedEventRecord,
  ProjectDeploymentRecord,
  ProjectRecord,
  SessionRecord,
} from "@agent-canvas/shared";

export const now = Date.parse("2026-06-20T06:00:00.000Z");

export function host(overrides: Partial<HostRecord> = {}): HostRecord {
  return {
    id: "host-1",
    name: "local",
    address: "127.0.0.1",
    daemonVersion: "test",
    capabilities: [
      { id: "runtime.claude-code", label: "Claude Code", available: true },
      { id: "runtime.codex-cli", label: "Codex CLI", available: false },
    ],
    lastSeen: new Date(now).toISOString(),
    status: "online",
    ...overrides,
  };
}

export function session(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "session-1",
    hostId: "host-1",
    contextId: "ctx-1",
    runtimeAdapter: "claude-code",
    status: "running",
    title: "Do the thing",
    prompt: "Please do the thing",
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    ...overrides,
  };
}

export function attention(overrides: Partial<AttentionItemRecord>): AttentionItemRecord {
  return {
    id: "attention-1",
    hostId: "host-1",
    sessionId: "session-1",
    type: "question",
    severity: "normal",
    title: "Question",
    createdAt: new Date(now).toISOString(),
    state: "open",
    ...overrides,
  };
}

export function event(overrides: Partial<NormalizedEventRecord> = {}): NormalizedEventRecord {
  return {
    id: "event-1",
    sessionId: "session-1",
    type: "progress",
    level: "info",
    summary: "Progress",
    timestamp: new Date(now).toISOString(),
    ...overrides,
  };
}

export function context(
  overrides: Partial<FilesystemContextRecord> = {},
): FilesystemContextRecord {
  return {
    id: "ctx-1",
    hostId: "host-1",
    path: "/work/agent-canvas",
    type: "repo_worktree",
    label: "workspace-label",
    createdAt: new Date(now).toISOString(),
    lastUsedAt: new Date(now).toISOString(),
    ...overrides,
  };
}

export function project(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  return {
    id: "project-1",
    name: "agent-canvas",
    repoUrl: "git@example.com:agent-canvas.git",
    defaultBranch: "main",
    createdAt: new Date(now).toISOString(),
    ...overrides,
  };
}

export function deployment(
  overrides: Partial<ProjectDeploymentRecord> = {},
): ProjectDeploymentRecord {
  return {
    id: "deployment-1",
    projectId: "project-1",
    hostId: "host-1",
    contextId: "ctx-1",
    path: "/work/agent-canvas",
    branch: "main",
    commit: "abc1234",
    dirty: false,
    worktrees: 1,
    syncedAt: new Date(now).toISOString(),
    ...overrides,
  };
}
