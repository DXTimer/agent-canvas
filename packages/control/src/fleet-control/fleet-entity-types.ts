import type {
  DaemonReleaseMetadata,
  GitHubPullRequestRecord,
  RuntimeAttachment,
  SessionPullRequestSummary,
  SourceSensitivity,
} from "@agent-canvas/shared";

export type Status =
  | "input"
  | "review"
  | "progress"
  | "idle"
  | "stopped"
  | "done"
  | "down"
  | "unknown";

export interface Line {
  t: string;
  c: string;
  extra?: string;
}

export interface Session {
  id: string;
  hostId: string;
  contextId: string;
  name: string;
  desc: string;
  status: Status;
  host: string;
  project: string;
  branch: string;
  tool: string;
  time: string;
  /**
   * ISO timestamp behind the rendered `time` label. Optional so hand-built test
   * fixtures stay valid; recency ordering falls back to a stable sort without it.
   */
  activityAt?: string;
  adapterSessionId?: string;
  parentSessionId?: string;
  runtimeAttachment?: RuntimeAttachment;
  disposition?: import("@agent-canvas/shared").SessionDisposition;
  contextRemovedAt?: string;
  forked: boolean;
  workingLabel?: string;
  activity?: import("@agent-canvas/shared").SessionBucketSummary["activity"];
  lines: Line[];
  pullRequests?: GitHubPullRequestRecord[];
  pullRequestSummary?: SessionPullRequestSummary;
}

export interface Machine {
  canStart?: boolean;
  id: string;
  name: string;
  addr: string;
  os: string;
  local: boolean;
  pairingState?: "paired" | "pairing" | "unpaired" | "error";
  status: "live" | "flaky" | "offline" | "new";
  tools: string[];
  wtAvailable?: boolean;
  allowedTools: string[];
  approvedRoots: string[];
  allowedSourceSensitivities?: SourceSensitivity[];
  terminalPermission: boolean;
  readOnly: boolean;
  sessions: number;
  load: number;
  diagnostics?: import("@agent-canvas/shared").HostResources;
  lastSeen: string;
  release?: DaemonReleaseMetadata;
  runtimeModes?: readonly import("@agent-canvas/shared").SessionRuntimeMode[];
}

export interface Dep {
  machineId: string;
  contextId: string;
  machine: string;
  path: string;
  branch: string;
  commit: string;
  dirty: boolean;
  worktrees: number;
  wtProvisioned?: boolean;
  synced: string;
}

export interface Project {
  id: string;
  name: string;
  repo: string;
  branch: string;
  deps: Dep[];
}
