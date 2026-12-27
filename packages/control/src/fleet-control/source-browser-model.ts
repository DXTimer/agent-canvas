import type {
  SourceTrustLevel,
  DataConnectionKind,
  DataConnectionRecord,
  ExternalDataAuditRecord,
  RefreshSourceRequest,
  SourceItemRecord,
  SourceItemState,
  SourceRevisionRecord,
  SourceSensitivity,
} from "@agent-canvas/shared";

export type SourceStatusFilter = "all" | "ready" | "attention" | "unavailable" | "trash";
export type SourceStatusTone = "positive" | "warning" | "danger" | "neutral";

export type SourceStatusInfo = {
  label: string;
  tone: SourceStatusTone;
  group: Exclude<SourceStatusFilter, "all">;
};

const sourceStatuses: Record<SourceItemState, SourceStatusInfo> = {
  metadata_only: { label: "Not captured", tone: "neutral", group: "unavailable" },
  source_available: { label: "Available to capture", tone: "neutral", group: "unavailable" },
  capturing: { label: "Capturing", tone: "neutral", group: "unavailable" },
  ready_on_main: { label: "Ready", tone: "positive", group: "ready" },
  ready_on_host: { label: "Ready on host", tone: "positive", group: "ready" },
  host_bound: { label: "Host only", tone: "warning", group: "attention" },
  stale: { label: "Update available", tone: "warning", group: "attention" },
  blocked: { label: "Needs attention", tone: "danger", group: "attention" },
  missing: { label: "Missing", tone: "danger", group: "unavailable" },
  deleted: { label: "In trash", tone: "danger", group: "trash" },
};

export function sourceStatusInfo(state: SourceItemState): SourceStatusInfo {
  return sourceStatuses[state];
}

export function defaultSourceSensitivity(kind: DataConnectionKind): SourceSensitivity {
  return kind === "postgresql" || kind === "posthog" || kind === "better-stack"
    ? "confidential"
    : "internal";
}

const directlyRefreshableKinds = new Set([
  "file",
  "image",
  "directory",
  "notion-page",
  "linear-issue",
  "better-stack-uptime-monitors-snapshot",
  "better-stack-uptime-incidents-snapshot",
]);

export function sourceRefreshRequest(
  source: SourceItemRecord,
  revision: SourceRevisionRecord | undefined,
): RefreshSourceRequest | undefined {
  if (
    !revision ||
    revision.sourceItemId !== source.id ||
    revision.id !== source.currentRevisionId ||
    !directlyRefreshableKinds.has(source.kind)
  ) {
    return undefined;
  }

  const request: RefreshSourceRequest = { sensitivity: revision.sensitivity };
  if (source.kind === "notion-page") {
    request.includeAttachments = revision.metadata.attachmentsRequested === true;
  }
  if (source.kind === "file" || source.kind === "image" || source.kind === "directory") {
    const mode = revision.metadata.captureMode;
    if (mode === "managed_copy" || mode === "reference_only") request.mode = mode;
  }
  if (source.kind === "directory" && Array.isArray(revision.metadata.ignore)) {
    const ignore = revision.metadata.ignore.filter(
      (value): value is string => typeof value === "string",
    );
    if (ignore.length === revision.metadata.ignore.length) request.ignore = ignore;
  }
  return request;
}

export function filterSourceItems(
  sources: SourceItemRecord[],
  connections: DataConnectionRecord[],
  options: { query: string; connectionId: string; status: SourceStatusFilter },
) {
  const normalized = options.query.trim().toLowerCase();
  const connectionLabels = new Map(
    connections.map((connection) => [connection.id, connection.label]),
  );
  return sources.filter((source) => {
    if (options.connectionId && source.connectionId !== options.connectionId) return false;
    if (options.status === "all" && source.state === "deleted") return false;
    if (options.status !== "all" && sourceStatusInfo(source.state).group !== options.status) {
      return false;
    }
    if (!normalized) return true;
    return `${source.title} ${sourceKindLabel(source.kind)} ${sourceStatusInfo(source.state).label} ${connectionLabels.get(source.connectionId) ?? ""}`
      .toLowerCase()
      .includes(normalized);
  });
}

export function sourceCountForConnection(sources: SourceItemRecord[], connectionId: string) {
  return sources.filter(
    (source) => source.connectionId === connectionId && source.state !== "deleted",
  ).length;
}

export function capturableSourceConnections(connections: DataConnectionRecord[]) {
  return connections.filter(
    (connection) => connection.kind !== "uploads" && connection.config?.hidden !== true,
  );
}

export function actionableSourceCount(sources: SourceItemRecord[]) {
  return sources.filter((source) => sourceStatusInfo(source.state).group === "attention").length;
}

export function friendlyAuditAction(action: string) {
  const known: Record<string, string> = {
    "retention.run": "Cleaned retained source data",
    "integration.mcp.capture": "Agent captured a source",
    "source.capture": "Captured a source",
    "source.refresh": "Refreshed a source",
    "source.place": "Added a source to a canvas",
    "connection.test": "Checked a connection",
    "connection.create": "Added a connection",
    "connection.update": "Changed a connection",
    "connection.delete": "Removed a connection",
    "connection.credential-bind": "Saved a connection's credential",
    "source.delete.soft": "Moved a source to the trash",
    "source.delete.restore": "Restored a source",
    "source.delete.purge": "Deleted a source permanently",
    "source.place-on-canvas": "Added a source to a canvas",
    "source.discovery": "Searched a connection",
    "source.origin.refresh": "Checked an original file",
    "source.origin.relink": "Pointed a source at a new location",
    "ingestion.run": "Read from a connection",
    "ingestion.cancel": "Stopped reading from a connection",
    "file-import.create": "Started an upload",
    "file-import.complete": "Finished an upload",
    "resource.download": "Downloaded a file",
    "content.gc.run": "Freed unused storage",
    "image-edit.save": "Saved an edited image",
    "provider-write-grant.request": "Asked to allow a change",
    "provider-write-grant.create": "Allowed a change",
    "provider-write-grant.revoke": "Revoked an allowed change",
    "provider-write.attempt": "An agent made an allowed change",
    "context.materialize": "Prepared sources for an agent",
  };
  return (
    known[action] ?? action.replaceAll(/[._-]+/g, " ").replace(/^./, (value) => value.toUpperCase())
  );
}

export function filterAudit(
  audit: ExternalDataAuditRecord[],
  outcome: ExternalDataAuditRecord["outcome"] | "all",
) {
  return outcome === "all" ? audit : audit.filter((entry) => entry.outcome === outcome);
}

const sourceKinds: Record<string, string> = {
  file: "File",
  image: "Image",
  directory: "Folder",
  upload: "Upload",
  "notion-page": "Notion page",
  "linear-issue": "Linear issue",
  "postgresql-query-snapshot": "Database query",
  "posthog-query-snapshot": "PostHog query",
  "better-stack-query-snapshot": "Better Stack logs",
  "better-stack-uptime-monitors-snapshot": "Uptime monitors",
  "better-stack-uptime-incidents-snapshot": "Uptime incidents",
};

/** "Notion page", never "notion-page". Unknown kinds read as words, not tokens. */
export function sourceKindLabel(kind: string) {
  const known = sourceKinds[kind];
  if (known) return known;
  const words = kind
    .replace(/[-_]snapshot$/, "")
    .replaceAll(/[-_]+/g, " ")
    .trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Source";
}

const sensitivities: Record<SourceSensitivity, string> = {
  public: "Public",
  internal: "Internal",
  confidential: "Confidential",
  restricted: "Restricted",
};

export function sensitivityLabel(value: SourceSensitivity) {
  return sensitivities[value] ?? value;
}

const trustLevels: Record<SourceTrustLevel, string> = {
  user: "Added by you",
  trusted_source: "Trusted source",
  untrusted_external: "Outside content",
};

/** How far agents should trust the content, in words. */
export function trustLabel(value: SourceTrustLevel) {
  return trustLevels[value] ?? "Unknown origin";
}

/** True while any source is mid-capture, the only time the list should poll. */
export function sourcesAreSettling(sources: SourceItemRecord[]) {
  return sources.some((source) => source.state === "capturing");
}

/** Why a trashed source can't be deleted yet, as sentences rather than record ids. */
export function purgeBlockedMessage(preview: { blockers: Array<{ kind: string; id: string }> }) {
  const counts = new Map<string, number>();
  let eligibleAt = "";
  for (const blocker of preview.blockers) {
    if (blocker.kind === "grace_period") eligibleAt = blocker.id;
    else counts.set(blocker.kind, (counts.get(blocker.kind) ?? 0) + 1);
  }
  const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);
  const reasons: string[] = [];
  if (eligibleAt) {
    const date = new Date(eligibleAt);
    reasons.push(
      `It stays recoverable until ${Number.isFinite(date.getTime()) ? date.toLocaleDateString() : "the recovery period ends"}.`,
    );
  }
  const describe: Record<string, (count: number) => string> = {
    graph_object: (n) => `It's still on ${n} canvas ${plural(n, "item", "items")}.`,
    context_package: (n) => `${n} saved context ${plural(n, "package uses", "packages use")} it.`,
    image_edit_lineage: (n) => `${n} edited ${plural(n, "image was", "images were")} made from it.`,
    content_hold: (n) =>
      `${n} running ${plural(n, "task is", "tasks are")} still using its content.`,
    derivation: () => "A preview of it is still being made.",
  };
  for (const [kind, count] of counts)
    reasons.push(
      describe[kind]?.(count) ?? `${count} other ${plural(count, "thing", "things")} still use it.`,
    );
  return `It can't be deleted permanently yet. ${reasons.join(" ")}`;
}
