import type {
  CreateProviderInstanceRequest,
  ProviderTransport,
  RuntimeAdapter,
} from "@agent-canvas/shared";
import {
  RUNTIME_ADAPTERS,
  deriveProviderInstanceId,
  isValidProviderInstanceId,
  isValidTransportForKind,
  normalizeProviderAccentColor,
  validTransportsForKind,
} from "@agent-canvas/shared";
import { withClaudeProfileFields } from "./claude-profile-ui-model";
import { providerBrandForKind } from "./provider-instance-picker";

// The driver kinds a user can add, in display order. Brand labels come from the
// picker's single source (`providerBrandForKind`).
export const WIZARD_DRIVER_KINDS: RuntimeAdapter[] = [...RUNTIME_ADAPTERS];

export type WizardDriverOption = {
  kind: RuntimeAdapter;
  label: string;
  transports: ProviderTransport[];
};

export function wizardDriverOptions(): WizardDriverOption[] {
  return WIZARD_DRIVER_KINDS.map((kind) => ({
    kind,
    label: providerBrandForKind(kind),
    transports: validTransportsForKind(kind),
  }));
}

// The default transport to select when a driver kind is chosen (its first valid
// transport — the plain PTY one).
export function defaultTransportForKind(kind: RuntimeAdapter): ProviderTransport {
  const [transport] = validTransportsForKind(kind);
  if (!transport) throw new Error(`No provider transports registered for ${kind}`);
  return transport;
}

// The accent swatches offered in Step 2 (kebab so both light/dark read well).
export const PROVIDER_ACCENT_SWATCHES = [
  "#4493f8",
  "#3fb950",
  "#db6d28",
  "#f85149",
  "#a371f7",
  "#2dd4bf",
] as const;

export type WizardDraft = {
  kind: RuntimeAdapter;
  transport: ProviderTransport;
  label: string;
  // Non-null once the user hand-edits the id, which stops the label->slug
  // derivation from overwriting it.
  idOverride: string | null;
  accentColor: string;
  // Step-3 config fields. `model` applies to structured harnesses;
  // `extraConfigJson` is optional free-form JSON merged
  // on top for any transport.
  hostId?: string;
  homePath: string;
  command: string;
  authMode: "subscription" | "configured";
  model: string;
  launchArgs: string;
  extraConfigJson: string;
};

export function emptyWizardDraft(): WizardDraft {
  const kind: RuntimeAdapter = "claude-code";
  return {
    kind,
    transport: defaultTransportForKind(kind),
    label: "",
    idOverride: null,
    accentColor: "",
    homePath: "",
    command: "",
    authMode: "subscription",
    model: "",
    launchArgs: "",
    extraConfigJson: "",
  };
}

// The derived instance id: an explicit override wins; otherwise `kind-slug(label)`.
export function wizardInstanceId(draft: WizardDraft): string {
  return draft.idOverride ?? deriveProviderInstanceId(draft.kind, draft.label);
}

export type ParsedExtraConfig =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; error: string };

export function parseExtraConfig(json: string): ParsedExtraConfig {
  const trimmed = json.trim();
  if (!trimmed) return { ok: true, value: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: "Config must be valid JSON." };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Config must be a JSON object." };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

// Assemble the persisted `config` object from the per-transport fields. Order:
// extra JSON first, then the typed fields (typed fields win), then accent.
export function buildWizardConfig(draft: WizardDraft): Record<string, unknown> {
  const extra = parseExtraConfig(draft.extraConfigJson);
  let config: Record<string, unknown> = extra.ok ? { ...extra.value } : {};
  if (draft.kind === "claude-code") config = withClaudeProfileFields(config, draft);
  const model = draft.model.trim();
  if (model) config.model = model;
  if (draft.transport === "codex-app-server" && draft.launchArgs.trim())
    config.launchArgs = draft.launchArgs.trim();
  const accent = normalizeProviderAccentColor(draft.accentColor);
  if (accent) config.accentColor = accent;
  return config;
}

export type WizardValidation = {
  idError: string | null;
  transportError: string | null;
  configError: string | null;
  // True when every step passes and the draft can be submitted.
  valid: boolean;
};

export function validateWizard(
  draft: WizardDraft,
  existingIds: ReadonlySet<string>,
): WizardValidation {
  const id = wizardInstanceId(draft);
  let idError: string | null = null;
  if (!id) idError = "A label (or explicit id) is required.";
  else if (!isValidProviderInstanceId(id))
    idError = "Id must be a lowercase slug (letters, digits, dashes), starting with a letter.";
  else if (existingIds.has(id)) idError = `A profile with id '${id}' already exists.`;

  const transportError = isValidTransportForKind(draft.kind, draft.transport)
    ? null
    : `Transport '${draft.transport}' is not valid for ${providerBrandForKind(draft.kind)}.`;

  let configError: string | null = null;
  const extra = parseExtraConfig(draft.extraConfigJson);
  if (!extra.ok) configError = extra.error;
  else if ([draft.homePath, draft.command].some((value) => /[\0\r\n]/.test(value)))
    configError = "Claude paths must be single-line values without null characters.";
  else if (
    draft.launchArgs.includes("\0") ||
    new TextEncoder().encode(draft.launchArgs).byteLength > 4096
  )
    configError = "Codex launch arguments are too large or invalid.";

  return {
    idError,
    transportError,
    configError,
    valid: !idError && !transportError && !configError,
  };
}

// Build the create request payload from a validated draft. Returns null when the
// draft is invalid (the caller shows the per-field errors from validateWizard).
export function buildCreateRequest(
  draft: WizardDraft,
  existingIds: ReadonlySet<string>,
): CreateProviderInstanceRequest | null {
  if (!validateWizard(draft, existingIds).valid) return null;
  return {
    id: wizardInstanceId(draft),
    kind: draft.kind,
    transport: draft.transport,
    label: draft.label.trim() || wizardInstanceId(draft),
    config: buildWizardConfig(draft),
    enabled: true,
    ...(draft.hostId ? { hostId: draft.hostId } : {}),
  };
}
