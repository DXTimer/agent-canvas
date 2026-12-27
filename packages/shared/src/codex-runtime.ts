/** Host-local runtime ownership. Installation state never implies a running process changed. */
export type CodexRuntimeSource = "desktop" | "external" | "managed";
export type CodexRuntimeIdentity = {
  id: string;
  source: CodexRuntimeSource;
  executable: string;
  version: string;
  fingerprint: string;
  generation: string;
};
export type CodexRuntimeInstallation = CodexRuntimeIdentity & {
  usable: boolean;
  problem?: string;
};
export type CodexRuntimeLease = {
  id: string;
  runtime: CodexRuntimeIdentity;
  sessionId?: string;
  pid?: number;
  startedAt: string;
};
export type CodexRuntimeSettings = {
  selectedId?: string;
  automaticUpdates: boolean;
  pinnedVersion?: string;
  lastCheckedAt?: string;
};
export type CodexRuntimeJob = {
  id: string;
  action: "discover" | "setup" | "update" | "check" | "login" | "refresh";
  state: "queued" | "running" | "waiting" | "completed" | "failed" | "cancelled";
  stage: string;
  createdAt: string;
  updatedAt: string;
  error?: string;
  login?: { url: string; code?: string };
};
export type CodexRuntimeState = {
  jobId?: string;
  hostId: string;
  installations: CodexRuntimeInstallation[];
  selected?: CodexRuntimeIdentity;
  settings: CodexRuntimeSettings;
  running: CodexRuntimeLease[];
  jobs: CodexRuntimeJob[];
  account: "unknown" | "signed_in" | "signed_out";
  recommendedVersion?: string;
};
export type CodexRuntimeAction =
  | { action: "discover" | "setup" | "update" | "check" | "refresh" }
  | { action: "login"; deviceCode: boolean }
  | { action: "cancel"; jobId: string }
  | {
      action: "configure";
      selectedId?: string | null;
      automaticUpdates?: boolean;
      pinnedVersion?: string | null;
    };
export type CodexRuntimeManifest = {
  schema: 1;
  adapter: 1;
  publishedAt: string;
  releases: {
    version: string;
    target: string;
    url: string;
    sha256: string;
    executableSha256: string;
    executable: string;
    acceptanceSha256: string;
  }[];
};
export type SignedCodexRuntimeManifest = { payload: string; signature: string };
