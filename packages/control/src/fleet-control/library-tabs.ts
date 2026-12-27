/** The Library's tabs, in the order they appear. */
export const LIBRARY_TABS = ["skills", "mcp", "bundles"] as const;
export type LibraryTab = (typeof LIBRARY_TABS)[number];

export function libraryTabFromParam(value: string | null | undefined): LibraryTab | undefined {
  return (LIBRARY_TABS as readonly string[]).includes(value ?? "")
    ? (value as LibraryTab)
    : undefined;
}
