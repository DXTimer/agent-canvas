import type { ProviderInstanceRecord, RuntimeAdapter } from "@agent-canvas/shared";
import {
  defaultInstanceIdForDriver,
  isSeededProviderInstanceId,
  normalizeProviderAccentColor,
} from "@agent-canvas/shared";
import { providerBrandForKind } from "./provider-instance-picker";

export type ProviderInstanceCardModel = {
  id: string;
  label: string;
  kind: RuntimeAdapter;
  transport: string;
  enabled: boolean;
  // A default (id === kind slug) OR a structured seed — either way re-seeded on
  // restart, so it may be edited/disabled but NOT deleted.
  isDefault: boolean;
  deletable: boolean;
  accentColor: string | undefined;
  // One-line "key: value, …" summary of the config object (accentColor omitted —
  // it is surfaced as the accent dot, not text).
  configSummary: string;
};

export type ProviderInstanceKindGroup = {
  kind: RuntimeAdapter;
  brand: string;
  cards: ProviderInstanceCardModel[];
};

const KIND_ORDER: RuntimeAdapter[] = ["claude-code", "codex-cli"];

function kindRank(kind: RuntimeAdapter): number {
  const index = KIND_ORDER.indexOf(kind);
  return index === -1 ? KIND_ORDER.length : index;
}

export function summarizeConfig(config: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(config)) {
    if (key === "accentColor") continue;
    if (value === undefined || value === null || value === "") continue;
    const rendered = Array.isArray(value)
      ? value.join(" ")
      : typeof value === "object"
        ? JSON.stringify(value)
        : String(value);
    parts.push(`${key}: ${rendered}`);
  }
  return parts.join(", ");
}

export function toProviderInstanceCardModel(
  instance: ProviderInstanceRecord,
): ProviderInstanceCardModel {
  const isDefault =
    instance.id === defaultInstanceIdForDriver(instance.kind) ||
    isSeededProviderInstanceId(instance.id);
  return {
    id: instance.id,
    label: instance.label,
    kind: instance.kind,
    transport: instance.transport,
    enabled: instance.enabled,
    isDefault,
    // Seeded defaults re-seed on restart, so deleting is futile — the daemon
    // denies it. Only custom instances are deletable.
    deletable: !isSeededProviderInstanceId(instance.id),
    accentColor: normalizeProviderAccentColor(
      typeof instance.config.accentColor === "string" ? instance.config.accentColor : undefined,
    ),
    configSummary: summarizeConfig(instance.config),
  };
}

// Group the catalog by kind (claude, codex, then any others) and, within a
// kind, defaults first then customs by id — the same ordering the picker uses.
export function groupProviderInstances(
  instances: ProviderInstanceRecord[],
): ProviderInstanceKindGroup[] {
  const byKind = new Map<RuntimeAdapter, ProviderInstanceCardModel[]>();
  for (const instance of instances) {
    const bucket = byKind.get(instance.kind);
    const card = toProviderInstanceCardModel(instance);
    if (bucket) bucket.push(card);
    else byKind.set(instance.kind, [card]);
  }
  const groups: ProviderInstanceKindGroup[] = [];
  for (const [kind, cards] of byKind.entries()) {
    cards.sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return a.id.localeCompare(b.id);
    });
    groups.push({ kind, brand: providerBrandForKind(kind), cards });
  }
  groups.sort((a, b) => {
    const rank = kindRank(a.kind) - kindRank(b.kind);
    return rank !== 0 ? rank : a.kind.localeCompare(b.kind);
  });
  return groups;
}
