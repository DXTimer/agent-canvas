import type {
  FilesystemContextRecord,
  ForkSessionRequest,
  RuntimeAdapter,
  SessionRecord,
  StartSessionRequest,
  ProviderSessionBinding,
} from "@agent-canvas/shared";
import type { ProviderLaunchExpectation } from "./provider-runtime/provider-launch-expectation";
import type { DaemonSessionLaunchAuthority } from "./session-launch-authority";

type SessionLifecycleStatement = {
  all<T = Record<string, never>>(...params: unknown[]): T[];
  get<T = Record<string, never>>(...params: unknown[]): T;
  run(...params: unknown[]): unknown;
};

export type SessionLifecycleDatabase = {
  prepare(sql: string): SessionLifecycleStatement;
};

export type RuntimeAdapterDispatch = {
  implemented(adapter: RuntimeAdapter): boolean;
  handler(adapter: RuntimeAdapter): { fork?: unknown };
  start(
    session: SessionRecord,
    context: FilesystemContextRecord,
    request: StartSessionRequest,
  ): void;
  fork(
    parentSession: SessionRecord,
    childSession: SessionRecord,
    context: FilesystemContextRecord,
    request: ForkSessionRequest,
  ): void;
  resolveAdapterSessionId(session: SessionRecord): string;
};

export type SessionStartRuntimeOptions = {
  prepareRuntime?: (
    session: SessionRecord,
    context: FilesystemContextRecord,
    signal?: AbortSignal,
  ) => Promise<
    | {
        start: () => Promise<void>;
        confirm: (binding: ProviderSessionBinding) => Promise<void>;
      }
    | undefined
  >;
  reservedSessionId?: string;
  /** Process-local proof supplied only by the durable launch queue or a verified peer daemon. */
  daemonLaunchAuthority?: DaemonSessionLaunchAuthority;
  signal?: AbortSignal;
  onProgress?: (progress: {
    phase: "resolving_context" | "naming_session" | "provisioning_worktree" | "starting_runtime";
    message: string;
  }) => void;
  /** Daemon-owned workflow pin; never populated from an external session request. */
  providerLaunchExpectation?: ProviderLaunchExpectation;
};
