import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  acquireFromDirectoryPicker,
  acquireFromDirectoryHandle,
  acquireFromDrop,
  acquireFromPaste,
  acquireFromPicker,
} from "./acquisition";
import {
  createCanvasPageCoordinateAdapter,
  placementFromClientPoint,
  placementFromViewportCenter,
} from "./placement";
import { chunkByteRanges, missingByteRanges } from "./ranges";
import { directoryPickerInputProps, FileImportAccessibilityBridge } from "./react";
import type { FileImportQueue } from "./queue";

describe("file acquisition and integration contracts", () => {
  test("adapts picker, paste, and directory picker files without reading bytes eagerly", () => {
    const plain = new File(["hello"], "hello.txt", {
      type: "text/plain",
      lastModified: 123,
    });
    const nested = Object.assign(new File(["csv"], "rows.csv", { type: "text/csv" }), {
      webkitRelativePath: "dataset/nested/rows.csv",
    });
    const picked = acquireFromPicker({ 0: plain, length: 1 });
    expect(picked).toMatchObject([
      {
        blob: plain,
        fileName: "hello.txt",
        lastModified: 123,
      },
    ]);
    expect(picked[0].declaredMediaType).toStartWith("text/plain");
    expect(acquireFromDirectoryPicker({ 0: nested, length: 1 })).toMatchObject([
      { fileName: "rows.csv", relativePath: "dataset/nested/rows.csv" },
    ]);
    expect(
      acquireFromPaste({
        files: { 0: plain, length: 1 },
        items: { length: 0 },
      } as unknown as DataTransfer),
    ).toHaveLength(1);
    expect(directoryPickerInputProps()).toMatchObject({
      type: "file",
      multiple: true,
      webkitdirectory: "",
    });
  });

  test("exhausts every legacy directory reader batch and preserves one root-relative path", async () => {
    const first = fileEntry(new File(["a"], "a.txt"));
    const second = fileEntry(new File(["b"], "b.txt"));
    const batches = [[first], [second], []];
    const root = {
      isFile: false,
      isDirectory: true,
      name: "folder",
      createReader: () => ({
        readEntries: (success: (entries: unknown[]) => void) =>
          success((batches.shift() ?? []) as unknown[]),
      }),
    };
    const dropped = await acquireFromDrop({
      files: { length: 0 },
      items: {
        0: {
          kind: "file",
          webkitGetAsEntry: () => root,
        },
        length: 1,
      },
    } as unknown as DataTransfer);
    expect(dropped.acquisitionChannel).toBe("directory");
    expect(dropped.files.map((file) => file.relativePath)).toEqual([
      "folder/a.txt",
      "folder/b.txt",
    ]);
  });

  test("walks the modern directory-handle API recursively", async () => {
    const file = new File(["nested"], "inside.txt", { type: "text/plain" });
    const child = {
      kind: "directory" as const,
      name: "child",
      async *values() {
        yield {
          kind: "file" as const,
          name: file.name,
          getFile: async () => file,
        };
      },
    };
    const root = {
      kind: "directory" as const,
      name: "root",
      async *values() {
        yield child;
      },
    };
    expect(await acquireFromDirectoryHandle(root)).toMatchObject([
      {
        fileName: "inside.txt",
        relativePath: "root/child/inside.txt",
      },
    ]);
  });

  test("stops directory acquisition at browser count, byte, depth, and name limits", async () => {
    const first = Object.assign(new File(["a"], "a.txt"), {
      webkitRelativePath: "root/a.txt",
    });
    const second = Object.assign(new File(["bb"], "b.txt"), {
      webkitRelativePath: "root/b.txt",
    });
    expect(() =>
      acquireFromDirectoryPicker({ 0: first, 1: second, length: 2 }, { maxFiles: 1 }),
    ).toThrow("file count");
    expect(() => acquireFromDirectoryPicker({ 0: second, length: 1 }, { maxBytes: 1 })).toThrow(
      "byte size",
    );
    expect(() => acquireFromDirectoryPicker({ 0: first, length: 1 }, { maxDepth: 1 })).toThrow(
      "depth",
    );
    expect(() =>
      acquireFromDirectoryPicker({ 0: first, length: 1 }, { maxFileNameBytes: 3 }),
    ).toThrow("file-name");
  });

  test("maps screen and viewport-center positions into finite canvas page coordinates", () => {
    const adapter = createCanvasPageCoordinateAdapter({
      screenToPage: ({ x, y }) => ({ x: (x - 10) / 2, y: (y + 6) / 2 }),
      viewportScreenBounds: () => ({ x: 10, y: 20, width: 200, height: 100 }),
    });
    expect(placementFromClientPoint({ clientX: 30, clientY: 14 }, adapter)).toEqual({
      x: 10,
      y: 10,
    });
    expect(placementFromViewportCenter(adapter)).toEqual({ x: 50, y: 38 });
  });

  test("computes exact resumable gaps and bounded chunks", () => {
    expect(
      chunkByteRanges(
        missingByteRanges(
          [
            { start: 6, end: 9 },
            { start: 0, end: 2 },
          ],
          12,
        ),
        3,
      ),
    ).toEqual([
      { start: 2, end: 5 },
      { start: 5, end: 6 },
      { start: 9, end: 12 },
    ]);
  });

  test("renders separate polite and assertive live regions for queue announcements", () => {
    const markup = renderToStaticMarkup(
      <FileImportAccessibilityBridge
        queue={{ subscribe: () => () => undefined } as unknown as FileImportQueue}
      />,
    );
    expect(markup).toContain('aria-live="polite"');
    expect(markup).toContain('role="status"');
    expect(markup).toContain('aria-live="assertive"');
    expect(markup).toContain('role="alert"');
  });
});

function fileEntry(file: File) {
  return {
    isFile: true,
    isDirectory: false,
    name: file.name,
    file: (success: (value: File) => void) => success(file),
  };
}
