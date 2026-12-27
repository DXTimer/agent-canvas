import type { TLExternalContent, TldrawOptions, TLUiOverrides } from "tldraw";

export const AGENT_CANVAS_TLDRAW_OPTIONS = {
  maxPages: 1,
  onClipboardPasteRaw(info) {
    return rawClipboardContainsFiles(info) ? false : undefined;
  },
  onBeforePasteFromClipboard({ content }) {
    return externalContentContainsFiles(content) ? false : undefined;
  },
  experimental__onDropOnCanvas({ event }) {
    return dataTransferContainsFiles(event.dataTransfer);
  },
} satisfies Partial<TldrawOptions>;

/**
 * Menu paste reads the async Clipboard API and bypasses the DOM capture surface that owns
 * managed file enqueueing. Removing these actions leaves keyboard/native paste events intact.
 */
export const AGENT_CANVAS_TLDRAW_OVERRIDES: TLUiOverrides = {
  actions(_editor, actions) {
    return withoutClipboardReadPasteActions(actions);
  },
};

export function withoutClipboardReadPasteActions<T extends Record<string, unknown>>(
  actions: T,
): Omit<T, "paste" | "paste-at-cursor" | "paste-plain-text-at-cursor"> {
  const next = { ...actions };
  delete next.paste;
  delete next["paste-at-cursor"];
  delete next["paste-plain-text-at-cursor"];
  return next;
}

export function dataTransferContainsFiles(
  dataTransfer: Pick<DataTransfer, "files" | "items" | "types">,
) {
  if (dataTransfer.files.length > 0) return true;
  if (Array.from(dataTransfer.items).some((item) => item.kind === "file")) return true;
  return Array.from(dataTransfer.types).some((type) => type.toLowerCase() === "files");
}

export function clipboardItemsContainFiles(items: readonly Pick<ClipboardItem, "types">[]) {
  return items.some((item) =>
    item.types.some((type) => type.trim().toLowerCase().startsWith("image/")),
  );
}

export function externalContentContainsFiles(content: TLExternalContent<unknown>) {
  return content.type === "files" || content.type === "file-replace";
}

function rawClipboardContainsFiles(
  info: Parameters<NonNullable<TldrawOptions["onClipboardPasteRaw"]>>[0],
) {
  return info.source === "native-event"
    ? Boolean(info.clipboardData && dataTransferContainsFiles(info.clipboardData))
    : clipboardItemsContainFiles(info.clipboardItems);
}
