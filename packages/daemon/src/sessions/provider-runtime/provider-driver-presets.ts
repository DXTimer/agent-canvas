import type {
  ProviderInstanceRecord,
  ProviderTransport,
  RuntimeAdapter,
} from "@agent-canvas/shared";

/** Driver presets require explicit operator opt-in. */
export const NATIVE_DRIVER_PRESETS: Partial<
  Record<RuntimeAdapter, { transport: ProviderTransport; config: Record<string, unknown> }>
> = {
  opencode: { transport: "opencode-sdk", config: {} },
};

export function withProviderDriverDefaults(
  instance: ProviderInstanceRecord,
): ProviderInstanceRecord {
  const preset = NATIVE_DRIVER_PRESETS[instance.kind];
  if (!preset) return instance;
  return { ...instance, config: { ...preset.config, ...instance.config } };
}
