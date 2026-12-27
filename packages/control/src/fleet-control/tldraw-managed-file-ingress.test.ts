import { expect, test } from "bun:test";
import {
  AGENT_CANVAS_TLDRAW_OPTIONS,
  AGENT_CANVAS_TLDRAW_OVERRIDES,
  clipboardItemsContainFiles,
  dataTransferContainsFiles,
  externalContentContainsFiles,
  withoutClipboardReadPasteActions,
} from "./tldraw-managed-file-ingress";

test("blocks file clipboard and drop content before tldraw can create native assets", () => {
  const fileTransfer = {
    files: { length: 1 },
    items: [],
    types: ["Files"],
  } as unknown as DataTransfer;
  expect(dataTransferContainsFiles(fileTransfer)).toBe(true);
  expect(
    AGENT_CANVAS_TLDRAW_OPTIONS.onClipboardPasteRaw?.({
      editor: {} as never,
      source: "native-event",
      event: {} as ClipboardEvent,
      clipboardData: fileTransfer,
      point: undefined,
    }),
  ).toBe(false);
  expect(
    AGENT_CANVAS_TLDRAW_OPTIONS.experimental__onDropOnCanvas?.({
      point: { x: 0, y: 0 },
      event: { dataTransfer: fileTransfer } as never,
    }),
  ).toBe(true);
});

test("removes clipboard-read paste actions while preserving unrelated menu actions", () => {
  const actions = {
    copy: { id: "copy" },
    paste: { id: "paste" },
    "paste-at-cursor": { id: "paste-at-cursor" },
    "paste-plain-text-at-cursor": { id: "paste-plain-text-at-cursor" },
  };
  expect(withoutClipboardReadPasteActions(actions)).toEqual({ copy: { id: "copy" } });
  expect(actions).toHaveProperty("paste");
  expect(
    AGENT_CANVAS_TLDRAW_OVERRIDES.actions?.({} as never, actions as never, {} as never) as unknown,
  ).toEqual({ copy: { id: "copy" } });
});

test("blocks parsed file content but preserves text and native tldraw clipboard data", () => {
  expect(externalContentContainsFiles({ type: "files", files: [] })).toBe(true);
  expect(externalContentContainsFiles({ type: "text", text: "hello" })).toBe(false);
  expect(clipboardItemsContainFiles([{ types: ["text/plain", "text/html"] }])).toBe(false);
  expect(clipboardItemsContainFiles([{ types: ["application/json"] }])).toBe(false);
  expect(clipboardItemsContainFiles([{ types: ["image/png"] }])).toBe(true);
  expect(
    AGENT_CANVAS_TLDRAW_OPTIONS.onBeforePasteFromClipboard?.({
      editor: {} as never,
      content: { type: "text", text: "hello" },
      source: "native-event",
    }),
  ).toBeUndefined();
});

test("detects Safari-style file items even when FileList is empty", () => {
  const transfer = {
    files: { length: 0 },
    items: [{ kind: "file" }],
    types: [],
  } as unknown as DataTransfer;
  expect(dataTransferContainsFiles(transfer)).toBe(true);
});
