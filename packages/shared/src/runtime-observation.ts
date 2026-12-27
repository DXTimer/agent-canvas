/** Provider evidence is separate from lifecycle status and from actionable RPC requests. */
export type RuntimeObservation = {
  source:
    | "codex-app-server"
    | "codex-pty"
    | "claude-sdk"
    | "opencode-sdk"
    | "claude-hooks"
    | "claude-registry"
    | "claude-agents";
  activity?: "running" | "idle" | "unknown" | "unavailable";
  /** A live native shell state does not mean the main agent is generating. */
  workKind?: "background";
  attention?: {
    id: string;
    kind: "input" | "approval" | "authentication" | "other";
    state: "waiting" | "resolved";
  };
  reason?: string;
  /** Native final with verified genuine-prompt ancestry; never a background callback. */
  rootWaitsResolved?: boolean;
};

export type RuntimeObservationEvent = RuntimeObservation & {
  type: "runtime_observation";
  timestamp: string;
  threadId?: string;
  parentThreadId?: string;
};

export type RuntimeActivityEvidence = {
  activity: NonNullable<RuntimeObservation["activity"]>;
  source: RuntimeObservation["source"];
  timestamp: string;
  reason?: string;
  workKind?: RuntimeObservation["workKind"];
};

export type RuntimeAttentionEvidence = NonNullable<RuntimeObservation["attention"]> & {
  source: RuntimeObservation["source"];
  timestamp: string;
  threadId?: string;
  parentThreadId?: string;
  reason?: string;
};

export type SessionRuntimeState = {
  /** One latest root observation per source; slower readers cannot erase newer evidence. */
  activity: Partial<Record<RuntimeObservation["source"], RuntimeActivityEvidence>>;
  /** Includes resolved receipts to reject late or replayed wait notifications. */
  attention: Record<string, RuntimeAttentionEvidence>;
  children: Record<string, RuntimeActivityEvidence>;
  /** Read views omit resolved receipts and fence their historical replay by source/thread.
   * The daemon's durable checkpoint keeps the individual receipts. */
  attentionWatermarks?: Record<string, string>;
  /** A reconnect cannot revive child work observed before the transport was lost. */
  unavailableAt?: string;
  /** Authoritative root snapshots also reject delayed waits whose IDs were not yet seen. */
  rootWaitResolutions?: Partial<
    Record<
      RuntimeObservation["source"],
      {
        timestamp: string;
        threadId: string;
      }
    >
  >;
};

/** Capture timestamp at daemon startup, then append these through the normal
 * event journal before reconciling live providers. An old checkpoint cannot
 * attest that its connection survived the daemon; its requests remain pending.
 */
export function runtimeObservationInvalidations(
  state: SessionRuntimeState | undefined,
  timestamp: string,
): RuntimeObservationEvent[] {
  if (!state || !Number.isFinite(Date.parse(timestamp))) return [];
  const sources = new Set<RuntimeObservation["source"]>([
    ...Object.values(state.activity).map((item) => item.source),
    ...Object.values(state.children).map((item) => item.source),
    ...Object.values(state.attention).map((item) => item.source),
  ]);
  return [...sources].map((source) => ({
    type: "runtime_observation",
    source,
    timestamp,
    activity: "unavailable",
    reason: "The daemon restarted; awaiting fresh provider evidence.",
  }));
}

export function reduceRuntimeObservation(
  previous: SessionRuntimeState | undefined,
  event: RuntimeObservationEvent,
): SessionRuntimeState {
  const state = previous ?? { activity: {}, attention: {}, children: {} };
  const timestamp = Date.parse(event.timestamp);
  if (!Number.isFinite(timestamp)) return state;
  let next = state;
  if (
    !event.parentThreadId &&
    event.activity === "unavailable" &&
    (!state.unavailableAt || Date.parse(state.unavailableAt) < timestamp)
  )
    next = { ...next, unavailableAt: event.timestamp };
  if (event.activity) {
    const evidence: RuntimeActivityEvidence = {
      activity: event.activity,
      source: event.source,
      timestamp: event.timestamp,
      ...(event.reason ? { reason: event.reason } : {}),
      ...(event.workKind ? { workKind: event.workKind } : {}),
    };
    const child = event.parentThreadId && event.threadId;
    const current = child ? state.children[child] : state.activity[event.source];
    if (
      (!current || Date.parse(current.timestamp) <= timestamp) &&
      (!current ||
        current.timestamp !== evidence.timestamp ||
        current.activity !== evidence.activity ||
        current.source !== evidence.source ||
        current.workKind !== evidence.workKind ||
        current.reason !== evidence.reason)
    ) {
      next = child
        ? { ...next, children: { ...next.children, [child]: evidence } }
        : { ...next, activity: { ...next.activity, [event.source]: evidence } };
    }
  }
  // A successful, identity-checked Claude roster snapshot is authoritative for
  // root hook waits, including ones whose matching completion hook was missed.
  // Keep a watermark independently of the latest roster wait: replayed hooks
  // may arrive after that roster has moved on to a different question.
  const resolvedSources: RuntimeObservation["source"][] =
    !event.parentThreadId &&
    event.threadId &&
    event.source === "claude-hooks" &&
    event.rootWaitsResolved
      ? ["claude-hooks", "claude-agents"]
      : event.source === "claude-agents" &&
          !event.parentThreadId &&
          event.threadId &&
          event.attention?.id === "provider-wait" &&
          event.attention.state === "resolved"
        ? ["claude-hooks"]
        : [];
  for (const source of resolvedSources) {
    const previousResolution = next.rootWaitResolutions?.[source];
    const advancesResolution =
      !previousResolution || Date.parse(previousResolution.timestamp) < timestamp;
    if (advancesResolution) {
      next = {
        ...next,
        rootWaitResolutions: {
          ...next.rootWaitResolutions,
          [source]: { timestamp: event.timestamp, threadId: event.threadId! },
        },
      };
    }
    if (advancesResolution || previousResolution?.threadId !== event.threadId) {
      let attention: SessionRuntimeState["attention"] | undefined;
      for (const [key, item] of Object.entries(next.attention)) {
        if (
          item.source !== source ||
          item.parentThreadId ||
          (item.threadId && item.threadId !== event.threadId) ||
          Date.parse(item.timestamp) >= timestamp
        )
          continue;
        // The root watermark rejects every older hook, including unknown IDs,
        // so individual receipts covered by it no longer need unbounded retention.
        attention ??= { ...next.attention };
        delete attention[key];
      }
      if (attention) next = { ...next, attention };
    }
  }
  if (event.attention) {
    const rootResolution = next.rootWaitResolutions?.[event.source];
    if (
      !event.parentThreadId &&
      rootResolution &&
      (!event.threadId || event.threadId === rootResolution.threadId) &&
      timestamp < Date.parse(rootResolution.timestamp)
    )
      return next;
    const key = `${event.source}:${event.threadId ?? "root"}:${event.attention.id}`;
    const current = state.attention[key];
    const watermark = state.attentionWatermarks?.[attentionScope(event)];
    if (!current && watermark && timestamp <= Date.parse(watermark)) return next;
    if (
      !current ||
      Date.parse(current.timestamp) < timestamp ||
      (Date.parse(current.timestamp) === timestamp &&
        event.attention.state === "resolved" &&
        (current.state !== "resolved" ||
          current.kind !== event.attention.kind ||
          current.parentThreadId !== event.parentThreadId ||
          current.reason !== event.reason))
    ) {
      next = {
        ...next,
        attention: {
          ...next.attention,
          [key]: {
            ...event.attention,
            source: event.source,
            timestamp: event.timestamp,
            ...(event.threadId ? { threadId: event.threadId } : {}),
            ...(event.parentThreadId ? { parentThreadId: event.parentThreadId } : {}),
            ...(event.reason ? { reason: event.reason } : {}),
          },
        },
      };
    }
  }
  return next;
}

function attentionScope(item: { source: RuntimeObservation["source"]; threadId?: string }) {
  return `${item.source}:${item.threadId ?? "root"}`;
}

/** A status read needs current waits, not the daemon's growing replay-receipt history.
 * Retained waits are always kept, including ones older than another request's resolution.
 * Fences prevent the client's retained event tail from resurrecting omitted receipts. */
export function runtimeObservationReadState(state: SessionRuntimeState): SessionRuntimeState {
  const attention: SessionRuntimeState["attention"] = {};
  const attentionWatermarks = { ...state.attentionWatermarks };
  let omitted = false;
  for (const [key, item] of Object.entries(state.attention)) {
    if (item.state === "waiting") {
      attention[key] = item;
      continue;
    }
    omitted = true;
    const scope = attentionScope(item);
    const previous = attentionWatermarks[scope];
    if (!previous || Date.parse(previous) < Date.parse(item.timestamp))
      attentionWatermarks[scope] = item.timestamp;
  }
  return omitted ? { ...state, attention, attentionWatermarks } : state;
}

/** Newest provider evidence wins; an idle root does not stop independently running children. */
export function latestRuntimeActivity(state: SessionRuntimeState | undefined) {
  const sourcePriority: Record<RuntimeObservation["source"], number> = {
    "codex-app-server": 4,
    "codex-pty": 3,
    "claude-sdk": 4,
    "opencode-sdk": 4,
    "claude-hooks": 3,
    "claude-registry": 2,
    "claude-agents": 1,
  };
  return Object.values(state?.activity ?? {}).reduce<RuntimeActivityEvidence | undefined>(
    (latest, value) =>
      !latest ||
      Date.parse(value.timestamp) > Date.parse(latest.timestamp) ||
      (value.timestamp === latest.timestamp &&
        sourcePriority[value.source] > sourcePriority[latest.source])
        ? value
        : latest,
    undefined,
  );
}

export function runtimeObservationWaits(state: SessionRuntimeState | undefined) {
  return Object.values(state?.attention ?? {}).filter((item) => item.state === "waiting");
}
