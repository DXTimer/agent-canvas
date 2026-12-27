/**
 * Settings is a page with one section per thing a person configures. The order
 * runs from preferences that belong to you (this browser) to configuration the
 * whole host or fleet shares.
 */
export const SETTINGS_SECTIONS = [
  "general",
  "composer",
  "voice",
  "terminal",
  "providers",
  "root",
  "workflows",
  "library",
  "connections",
  "credentials",
  "data",
] as const;

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number];

export function settingsSectionFromParam(value: string | null | undefined) {
  if (!value) return undefined;
  // `settings=1` was the dialog's on/off flag; it now lands on General.
  if (value === "1") return "general" as const;
  return (SETTINGS_SECTIONS as readonly string[]).includes(value)
    ? (value as SettingsSectionId)
    : undefined;
}
