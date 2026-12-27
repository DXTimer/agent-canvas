import {
  defaultInstanceIdForDriver,
  defaultNewSessionInstanceIdForKind,
  isValidTransportForKind,
} from "@agent-canvas/shared";
import type {
  ProviderInstanceRecord,
  ProviderTransport,
  RuntimeAdapter,
} from "@agent-canvas/shared";
import { runtimeAdapterForTool } from "./session-compose-helpers";

// Instance-aware view over the real, persisted `ProviderInstanceRecord[]` that
// backs the composer's PROFILE picker. This replaces the old hardcoded tool list
// (`["claude","codex","gemini","cursor"]`): the composer now selects a
// concrete provider INSTANCE (profile / harness / transport), which is what
// threads `providerInstanceId` to the daemon. The two Codex transports
// (`codex-pty` vs `codex-app-server`) are distinct instances of the same kind —
// surfacing both, clearly labelled, is the whole point of this slice.

// Human brand label per driver kind. Used to build a clean, transport-qualified
// picker label ("Claude · claude-pty") independent of the raw seeded instance
// label, so the picker reads uniformly whatever a driver stamped its rows.
const PROVIDER_BRAND: Partial<Record<RuntimeAdapter, string>> = {
  "claude-code": "Claude",
  "codex-cli": "Codex",
  cursor: "Cursor",
  grok: "Grok",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  acp: "Custom ACP",
};

export function providerBrandForKind(kind: RuntimeAdapter): string {
  return PROVIDER_BRAND[kind] ?? kind;
}

// The composer's coarse UI "tool" slug for a driver kind — the inverse of
// `runtimeAdapterForTool`. Keeps the existing availability / bypass+chrome
// toggle / accent-color logic (which keys off "claude" | "codex")
// working after an instance is picked.
export function uiToolForKind(kind: RuntimeAdapter): string {
  if (kind === "claude-code") return "claude";
  if (kind === "codex-cli") return "codex";
  return kind;
}

// A transport-qualified label distinguishes profiles for the same provider.
export function providerInstanceOptionLabel(instance: ProviderInstanceRecord): string {
  return `${providerBrandForKind(instance.kind)} · ${instance.transport}`;
}

// Group instances by kind (claude-code, codex-cli, then any others) and,
// within a kind, the default instance (id === kind slug) before custom
// transports. This places the two Codex transports adjacent so their distinction
// is obvious in the flat picker list.
const KIND_ORDER: RuntimeAdapter[] = ["claude-code", "codex-cli"];

function kindRank(kind: RuntimeAdapter): number {
  const index = KIND_ORDER.indexOf(kind);
  return index === -1 ? KIND_ORDER.length : index;
}

export function sortProviderInstances(
  instances: ProviderInstanceRecord[],
): ProviderInstanceRecord[] {
  return instances.slice().sort((a, b) => {
    const rank = kindRank(a.kind) - kindRank(b.kind);
    if (rank !== 0) return rank;
    const aDefault = a.id === defaultInstanceIdForDriver(a.kind) ? 0 : 1;
    const bDefault = b.id === defaultInstanceIdForDriver(b.kind) ? 0 : 1;
    if (aDefault !== bDefault) return aDefault - bDefault;
    return a.id.localeCompare(b.id);
  });
}

// The enabled instances the picker offers, in display order. Disabled instances
// are excluded here too (defense in depth — the daemon already only ships
// enabled ones over the snapshot / endpoint).
export function pickerProviderInstances(
  instances: ProviderInstanceRecord[],
): ProviderInstanceRecord[] {
  return sortProviderInstances(
    instances.filter(
      (instance) => instance.enabled && isValidTransportForKind(instance.kind, instance.transport),
    ),
  );
}

// Resolve the effective selected instance for display + threading. An explicit
// `cProviderInstanceId` wins when it still maps to an enabled instance;
// otherwise it falls back to the kind's SDK-first new-session default
// (`defaultNewSessionInstanceIdForKind` — claude-sdk for Claude), matching what
// `startSessionRequestFromCompose` threads when nothing is picked, so the
// pre-selected profile and the actually-started transport agree.
export function resolveSelectedProviderInstance({
  instances,
  cTool,
  cProviderInstanceId,
  hostId,
}: {
  instances: ProviderInstanceRecord[];
  cTool: string;
  cProviderInstanceId: string;
  hostId?: string;
}): { instanceId: string; instance: ProviderInstanceRecord | undefined } {
  const enabled = instances.filter(
    (instance) =>
      (!hostId || instance.hostId === hostId) &&
      instance.enabled &&
      isValidTransportForKind(instance.kind, instance.transport),
  );
  const explicit = cProviderInstanceId
    ? enabled.find((instance) => instance.id === cProviderInstanceId)
    : undefined;
  if (explicit) return { instanceId: explicit.id, instance: explicit };
  const kind = runtimeAdapterForTool(cTool);
  const defaultId = kind ? defaultNewSessionInstanceIdForKind(kind) : cTool;
  return { instanceId: defaultId, instance: enabled.find((instance) => instance.id === defaultId) };
}

// Transport label for a surface that ALREADY carries the brand (as an icon).
// "Claude · claude-sdk" spends most of its width restating the mark next to it;
// once the mark is there the only new information is the transport, so these
// drop the brand prefix the transport slug repeats.
const TRANSPORT_LABEL: Record<ProviderTransport, string> = {
  "claude-pty": "terminal",
  "claude-sdk": "SDK",
  "codex-pty": "terminal",
  "codex-app-server": "app server",
  "opencode-sdk": "SDK",
};

export function providerTransportLabel(transport: ProviderTransport): string {
  return TRANSPORT_LABEL[transport] ?? transport;
}
