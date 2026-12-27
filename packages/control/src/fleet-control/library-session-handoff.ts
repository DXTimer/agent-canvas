import type {
  LibraryAssetRef,
  ProviderInstanceRecord,
  SessionLibraryOverlay,
} from "@agent-canvas/shared";
import { isValidTransportForKind } from "@agent-canvas/shared";
import { runtimeAdapterForTool } from "./session-compose-helpers";

/**
 * The provider instance a Library "Use in session" hand-off should keep.
 *
 * These actions used to blank `cProviderInstanceId` unconditionally, which
 * looks harmless but is not: with no explicit pick,
 * `startSessionRequestFromCompose` falls back to
 * `defaultNewSessionInstanceIdForKind` — `claude-sdk` for Claude. So a user who
 * had deliberately chosen the `claude-pty` profile, then pushed a Library MCP
 * into the composer, silently got an SDK session instead, and the terminal
 * transport they were setting up for was gone with no message.
 *
 * The blank was only ever needed when the hand-off RETARGETS the harness (a
 * Codex asset pushed into a Claude-shaped composer), where the held instance is
 * for the wrong kind. Keep the explicit pick whenever it still runs the asset's
 * harness, and drop it only when it genuinely cannot.
 *
 * Retired profiles are excluded by the same transport matrix as the daemon.
 */
export function providerInstanceForLibraryHandoff({
  instances,
  currentInstanceId,
  targetTool,
}: {
  instances: ProviderInstanceRecord[];
  currentInstanceId: string;
  targetTool: string;
}): string {
  if (!currentInstanceId) return "";
  const current = instances.find(
    (instance) => instance.id === currentInstanceId && instance.enabled,
  );
  if (!current || !isValidTransportForKind(current.kind, current.transport)) return "";
  const targetKind = runtimeAdapterForTool(targetTool);
  if (targetKind && current.kind !== targetKind) return "";
  return current.id;
}

export function sameLibraryAsset(a: LibraryAssetRef, b: LibraryAssetRef) {
  return a.kind === b.kind && a.assetId === b.assetId;
}

/**
 * Add one Library asset to the composer's pending overlay.
 *
 * "Use in session" used to REPLACE the overlay, so attaching a second MCP threw
 * the first away and the only way to run two was to stop, build a preset, save
 * it, and hand that off. Attaching is additive now, and idempotent: pushing the
 * same asset twice is a no-op rather than a duplicate the daemon would have to
 * dedupe (`uniqueItems`).
 *
 * `presetId` is dropped as soon as the item set diverges from the preset that
 * seeded it. The daemon only reads `presetId` when `items` is empty, so this
 * costs nothing there — it stops the composer banner from claiming a session
 * carries "the Research preset" when it actually carries that preset plus two
 * MCPs the user attached by hand.
 */
export function withLibraryOverlayItem(
  overlay: SessionLibraryOverlay | null | undefined,
  item: LibraryAssetRef,
): SessionLibraryOverlay {
  const items = overlay?.items ?? [];
  if (items.some((candidate) => sameLibraryAsset(candidate, item))) {
    return overlay ?? { items };
  }
  return { items: [...items, item] };
}

/**
 * Attach every item of a bundle. The bundle is recorded as provenance only
 * when it is all that is attached; mixed with other items, it isn't.
 */
export function withLibraryBundle(
  overlay: SessionLibraryOverlay | null | undefined,
  bundle: { id: string; items: readonly LibraryAssetRef[] },
): SessionLibraryOverlay {
  const existing = overlay?.items ?? [];
  const items = [...existing];
  for (const item of bundle.items)
    if (!items.some((candidate) => sameLibraryAsset(candidate, item)))
      items.push({ kind: item.kind, assetId: item.assetId });
  return existing.length ? { items } : { presetId: bundle.id, items };
}

/**
 * Remove one Library asset from the pending overlay, collapsing to `null` when
 * nothing is left — the composer treats a null overlay as "no overlay", and an
 * empty `items` array would otherwise be sent as an overlay the daemon rejects
 * ("A session Library overlay must include an asset.").
 */
export function withoutLibraryOverlayItem(
  overlay: SessionLibraryOverlay | null | undefined,
  item: LibraryAssetRef,
): SessionLibraryOverlay | null {
  const items = (overlay?.items ?? []).filter((candidate) => !sameLibraryAsset(candidate, item));
  return items.length ? { items } : null;
}
