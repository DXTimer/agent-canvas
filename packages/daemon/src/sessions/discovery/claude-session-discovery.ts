import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { RuntimeEvent } from "@agent-canvas/shared";
import type {
  ClaudeDiscoverySourceHealth,
  ClaudeSessionDiscoverySnapshot,
  DiscoveredClaudeSession,
} from "../../../../shared/src/session-discovery";
import {
  defaultClaudeDiscoveryProfile,
  readClaudeAgents,
  readClaudeRegistry,
  type ClaudeDiscoveryProfile,
  type ClaudeTelemetryRecord,
} from "./claude-telemetry-readers";
import { claudeDiscoveryAdoptionAvailability } from "./claude-discovery-adoption";
import { findClaudeNativeTranscript } from "./claude-native-transcript";

export type ManagedClaudeDiscoverySession = {
  sessionId: string;
  nativeSessionId: string;
  /** Hooks keep the logical root identity when Claude continues under a new native ID. */
  observationThreadId?: string;
  /** The configuration directory the managed runtime actually uses. */
  configDir: string;
  providerInstanceId?: string;
  observeTranscript?: boolean;
};

type Observation = Extract<RuntimeEvent, { type: "runtime_observation" }>;
type Source = "claude-registry" | "claude-agents";
type CachedRecord = { record: ClaudeTelemetryRecord; observedAt: number; present: boolean };
type ProfileState = {
  profile: ClaudeDiscoveryProfile;
  registry: Map<string, CachedRecord>;
  agents: Map<string, CachedRecord>;
  health: Record<Source, ClaudeDiscoverySourceHealth>;
};

export type ClaudeSessionDiscoveryOptions = {
  hostId: string;
  profiles?: ClaudeDiscoveryProfile[];
  managedSessions: () => ManagedClaudeDiscoverySession[];
  emitObservation: (event: Observation) => void | Promise<void>;
  /** Reuses the daemon's existing incremental transcript ingestor and usage deduplication. */
  ingestTranscript?: (sessionId: string, transcriptPath: string) => Promise<void>;
  registryIntervalMs?: number;
  agentsIntervalMs?: number;
  /** Reader injection supports contract tests; acceptance still requires the real readers. */
  readRegistry?: typeof readClaudeRegistry;
  readAgents?: typeof readClaudeAgents;
  now?: () => number;
};

function recordKey(record: ClaudeTelemetryRecord) {
  return record.nativeSessionId
    ? `native:${record.nativeSessionId}`
    : `background:${record.backgroundId}`;
}

function identity(hostId: string, configDir: string, record: ClaudeTelemetryRecord) {
  return createHash("sha256")
    .update(JSON.stringify([hostId, configDir, recordKey(record)]))
    .digest("hex");
}

function activity(record: ClaudeTelemetryRecord): Observation["activity"] {
  const value = record.status ?? record.state;
  if (["busy", "running", "active", "shell"].includes(value ?? "")) return "running";
  if (["idle", "blocked", "waiting", "done", "completed", "failed"].includes(value ?? ""))
    return "idle";
  return "unknown";
}

function waiting(record: ClaudeTelemetryRecord): Observation["attention"] | undefined {
  if (!record.waitingFor && record.state !== "blocked" && record.state !== "waiting") return;
  const reason = record.waitingFor?.toLowerCase() ?? "";
  const kind = /permission|approval/.test(reason)
    ? "approval"
    : /auth|login|sign.?in/.test(reason)
      ? "authentication"
      : /input|question|answer|user/.test(reason)
        ? "input"
        : "other";
  return { id: "provider-wait", kind, state: "waiting" };
}

function safeError(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") return "Claude telemetry source is unavailable.";
  if (code === "EACCES" || code === "EPERM") return "Claude telemetry source is not readable.";
  if ((error as { killed?: boolean } | undefined)?.killed)
    return "Claude telemetry command timed out.";
  // Do not expose error.message: execFile errors include wrapper output and command paths.
  return "Claude telemetry refresh failed; retaining the previous observation.";
}

/**
 * A host-local read-only observer. No roster result attaches, resumes, stops or sends input
 * to a provider. Registry and CLI polls cannot overlap with themselves, including manual refresh.
 */
export function createClaudeSessionDiscovery(options: ClaudeSessionDiscoveryOptions) {
  const now = options.now ?? Date.now;
  const registryInterval = Math.max(250, options.registryIntervalMs ?? 2_000);
  const agentsInterval = Math.max(1_000, options.agentsIntervalMs ?? 30_000);
  const profiles = new Map<string, ProfileState>();
  function enrollProfile(input: ClaudeDiscoveryProfile) {
    const profile = { ...input, configDir: resolve(input.configDir) };
    if (profiles.has(profile.configDir)) return;
    profiles.set(profile.configDir, {
      profile,
      registry: new Map(),
      agents: new Map(),
      health: {
        "claude-registry": { configDir: profile.configDir, source: "claude-registry" },
        "claude-agents": { configDir: profile.configDir, source: "claude-agents" },
      },
    });
  }
  for (const input of options.profiles ?? [defaultClaudeDiscoveryProfile()]) enrollProfile(input);

  function enrollManagedProfiles() {
    for (const session of options.managedSessions())
      enrollProfile({ configDir: session.configDir });
  }
  let stopped = false;
  let started = false;
  let registryTimer: ReturnType<typeof setInterval> | undefined;
  let agentsTimer: ReturnType<typeof setInterval> | undefined;
  const inflight: Partial<Record<Source, Promise<void>>> = {};
  const emitted = new Map<string, { signature: string; at: number }>();
  const transcripts = new Map<string, { path?: string; checkedAt: number; identity: string }>();
  let transcriptRefresh: Promise<void> | undefined;
  let emissionQueue = Promise.resolve();

  function fresh(state: ProfileState, source: Source, record: CachedRecord | undefined) {
    const limit = source === "claude-registry" ? registryInterval * 3 : agentsInterval * 2.5;
    return Boolean(
      record?.present && !state.health[source].error && now() - record.observedAt <= limit,
    );
  }

  function findManaged(
    managed: ManagedClaudeDiscoverySession[],
    state: ProfileState,
    nativeSessionId: string | undefined,
  ) {
    if (!nativeSessionId) return undefined;
    return managed.find(
      (session) =>
        session.nativeSessionId === nativeSessionId &&
        resolve(session.configDir) === state.profile.configDir,
    );
  }

  function snapshot(): ClaudeSessionDiscoverySnapshot {
    const managed = options.managedSessions();
    const sessions: DiscoveredClaudeSession[] = [];
    for (const state of profiles.values()) {
      const keys = new Set([...state.registry.keys(), ...state.agents.keys()]);
      for (const key of keys) {
        const registry = state.registry.get(key);
        const agents = state.agents.get(key);
        const merged = {
          ...agents?.record,
          ...Object.fromEntries(
            Object.entries(registry?.record ?? {}).filter(([, value]) => value !== undefined),
          ),
        } as ClaudeTelemetryRecord;
        const registryFresh = fresh(state, "claude-registry", registry);
        const agentsFresh = fresh(state, "claude-agents", agents);
        // Preserve raw open enums only from a currently authoritative source.
        // An old CLI waiting snapshot must not contradict newer registry activity.
        const cliOvertaken =
          registryFresh && (registry?.record.statusUpdatedAt ?? 0) > (agents?.observedAt ?? 0);
        merged.waitingFor = agentsFresh && !cliOvertaken ? agents?.record.waitingFor : undefined;
        merged.status = registryFresh
          ? registry?.record.status
          : agentsFresh
            ? agents?.record.status
            : undefined;
        merged.state = agentsFresh && !registryFresh ? agents?.record.state : undefined;
        if (!registryFresh && agentsFresh) merged.kind = agents?.record.kind;
        const row: DiscoveredClaudeSession = {
          ...merged,
          id: identity(options.hostId, state.profile.configDir, merged),
          hostId: options.hostId,
          providerKind: "claude-code",
          configDir: state.profile.configDir,
          processVerified: registryFresh && Boolean(registry?.record.processVerified),
          registryObservedAt: registry ? new Date(registry.observedAt).toISOString() : undefined,
          agentsObservedAt: agents ? new Date(agents.observedAt).toISOString() : undefined,
          stale: !registryFresh && !agentsFresh,
          managedSessionId: findManaged(managed, state, merged.nativeSessionId)?.sessionId,
        };
        row.adoption = claudeDiscoveryAdoptionAvailability(
          row,
          state.health["claude-agents"],
          now(),
        );
        sessions.push(row);
      }
    }
    return {
      hostId: options.hostId,
      observedAt: new Date(now()).toISOString(),
      sessions: sessions.sort(
        (left, right) =>
          (right.updatedAt ?? right.startedAt ?? 0) - (left.updatedAt ?? left.startedAt ?? 0),
      ),
      sources: [...profiles.values()].flatMap((state) =>
        Object.values(state.health).map((health) => ({ ...health })),
      ),
    };
  }

  async function emit(
    session: ManagedClaudeDiscoverySession,
    value: Omit<
      Observation,
      "sessionId" | "providerInstanceId" | "providerKind" | "threadId" | "type"
    >,
  ) {
    if (stopped) return;
    const key = `${session.sessionId}:${value.source}:${value.attention ? "attention" : "activity"}`;
    const signature = JSON.stringify({ ...value, timestamp: undefined });
    const previous = emitted.get(key);
    // A bounded heartbeat refreshes evidence without filling the ledger every two seconds.
    if (
      previous?.signature === signature &&
      (value.activity === "unavailable" || now() - previous.at < agentsInterval)
    )
      return;
    await options.emitObservation({
      ...value,
      type: "runtime_observation",
      sessionId: session.sessionId,
      threadId: session.observationThreadId ?? session.nativeSessionId,
      providerInstanceId: session.providerInstanceId ?? "claude-code",
      providerKind: "claude-code",
    });
    emitted.set(key, { signature, at: now() });
  }

  async function reconcile() {
    const managed = options.managedSessions();
    for (const state of profiles.values()) {
      for (const key of new Set([...state.registry.keys(), ...state.agents.keys()])) {
        const registry = state.registry.get(key);
        const agents = state.agents.get(key);
        const session = findManaged(
          managed,
          state,
          registry?.record.nativeSessionId ?? agents?.record.nativeSessionId,
        );
        if (!session) continue;
        const registryFresh =
          fresh(state, "claude-registry", registry) && registry?.record.processVerified;
        if (registryFresh && registry) {
          await emit(session, {
            source: "claude-registry",
            activity: activity(registry.record),
            ...(registry.record.status === "shell" ? { workKind: "background" as const } : {}),
            reason: `Claude registry reports ${registry.record.status ?? "an unknown state"}; process identity verified.`,
            timestamp: new Date(registry.observedAt).toISOString(),
          });
        } else if (registry) {
          await emit(session, {
            source: "claude-registry",
            activity: "unavailable",
            reason:
              "Claude registry telemetry is stale or the original process is no longer observable.",
            timestamp: new Date(now()).toISOString(),
          });
        }
        if (!fresh(state, "claude-agents", agents) || !agents) {
          if (agents?.record.kind === "background" && !registryFresh) {
            await emit(session, {
              source: "claude-agents",
              activity: "unavailable",
              reason: "Claude agents telemetry is stale or the session is no longer observable.",
              timestamp: new Date(now()).toISOString(),
            });
          }
          continue;
        }
        const interactiveVerified = registryFresh && registry?.record.pid === agents.record.pid;
        if (agents.record.kind !== "background" && !interactiveVerified) continue;
        if (!registryFresh) {
          await emit(session, {
            source: "claude-agents",
            activity: activity(agents.record),
            reason: `Claude agents reports ${agents.record.status ?? agents.record.state ?? "an unknown state"}.`,
            timestamp: new Date(agents.observedAt).toISOString(),
          });
        }
        const attention = waiting(agents.record);
        // A slow read cannot reassert a waiting snapshot overtaken by a registry transition.
        if (
          attention &&
          registryFresh &&
          (registry?.record.statusUpdatedAt ?? 0) > agents.observedAt
        )
          continue;
        await emit(session, {
          source: "claude-agents",
          attention: attention ?? { id: "provider-wait", kind: "other", state: "resolved" },
          reason: attention
            ? (agents.record.waitingFor ?? `Claude agents reports ${agents.record.state}.`)
            : "Claude agents reports no pending input or approval.",
          timestamp: new Date(agents.observedAt).toISOString(),
        });
      }
    }
  }

  async function refreshTranscripts() {
    if (!options.ingestTranscript || stopped) return;
    const managed = options.managedSessions();
    for (const session of managed) {
      if (!session.observeTranscript) continue;
      const identity = JSON.stringify([resolve(session.configDir), session.nativeSessionId]);
      let cached = transcripts.get(session.sessionId);
      if (!cached || cached.identity !== identity || now() - cached.checkedAt >= agentsInterval) {
        cached = {
          identity,
          checkedAt: now(),
          path: await findClaudeNativeTranscript(session.configDir, session.nativeSessionId),
        };
        transcripts.set(session.sessionId, cached);
      }
      if (cached.path && !stopped) await options.ingestTranscript(session.sessionId, cached.path);
    }
    const observed = new Set(
      managed.filter((session) => session.observeTranscript).map((session) => session.sessionId),
    );
    for (const sessionId of transcripts.keys())
      if (!observed.has(sessionId)) transcripts.delete(sessionId);
  }

  function pollTranscripts() {
    if (transcriptRefresh) return transcriptRefresh;
    const task = refreshTranscripts().catch(() => {
      console.error("External Claude transcript ingestion failed; the next poll will retry.");
    });
    transcriptRefresh = task;
    void task.finally(() => {
      transcriptRefresh = undefined;
    });
    return task;
  }

  function refresh(source: Source): Promise<void> {
    if (inflight[source]) return inflight[source]!;
    if (stopped) return Promise.resolve();
    enrollManagedProfiles();
    const task = (async () => {
      await Promise.all(
        [...profiles.values()].map(async (state) => {
          const attemptedAt = now();
          state.health[source].lastAttemptAt = new Date(attemptedAt).toISOString();
          try {
            const records =
              source === "claude-registry"
                ? await (options.readRegistry ?? readClaudeRegistry)(state.profile)
                : await (options.readAgents ?? readClaudeAgents)(state.profile);
            if (stopped) return;
            const cache = source === "claude-registry" ? state.registry : state.agents;
            for (const previous of cache.values()) previous.present = false;
            const seen = new Set<string>();
            for (const record of records) {
              const key = recordKey(record);
              const duplicate = seen.has(key);
              cache.set(key, {
                record: duplicate ? { ...record, processVerified: false } : record,
                observedAt: attemptedAt,
                present: true,
              });
              seen.add(key);
            }
            // Keep disappeared rows long enough to explain lost telemetry, with a bounded cache.
            for (const [key, row] of cache) {
              if (!row.present && now() - row.observedAt > 86_400_000) cache.delete(key);
            }
            while (cache.size > 10_000) cache.delete(cache.keys().next().value!);
            state.health[source].lastSuccessAt = new Date(now()).toISOString();
            delete state.health[source].error;
          } catch (error) {
            state.health[source].error = safeError(error);
          }
        }),
      );
      emissionQueue = emissionQueue.then(reconcile).catch(() => {
        // A consumer error must not stop future polls or leak an unhandled rejection.
      });
      await emissionQueue;
      if (source === "claude-registry") {
        // A large history replay must not hold up the fast registry poll.
        void pollTranscripts();
      }
    })();
    inflight[source] = task;
    void task.finally(() => {
      delete inflight[source];
    });
    return task;
  }

  return {
    snapshot,
    refreshRegistry: () => refresh("claude-registry"),
    refreshAgents: () => refresh("claude-agents"),
    refreshTranscripts: pollTranscripts,
    start() {
      if (started || stopped) return;
      started = true;
      void refresh("claude-registry");
      void refresh("claude-agents");
      registryTimer = setInterval(() => {
        void refresh("claude-registry");
      }, registryInterval);
      agentsTimer = setInterval(() => {
        void refresh("claude-agents");
      }, agentsInterval);
      registryTimer.unref();
      agentsTimer.unref();
    },
    stop() {
      stopped = true;
      if (registryTimer) clearInterval(registryTimer);
      if (agentsTimer) clearInterval(agentsTimer);
    },
  };
}
