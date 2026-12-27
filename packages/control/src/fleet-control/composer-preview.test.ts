import { expect, test } from "bun:test";
import { contextPreviewDetail, nextPastedTextName, textComposerPreview } from "./composer-preview";

test("large pasted text filenames remain unique across draft files and pending uploads", () => {
  expect(nextPastedTextName([])).toBe("pasted-text.txt");
  expect(nextPastedTextName(["PASTED-TEXT.TXT", "pasted-text-2.txt", "other.txt"])).toBe(
    "pasted-text-3.txt",
  );
});

test("previews retain reference line ranges and shorten displayed text without changing the original", () => {
  expect(
    contextPreviewDetail({
      id: "selection",
      kind: "quote",
      label: "Selection",
      path: "src/app.ts",
      startLine: 8,
      endLine: 12,
      revision: "main",
    }),
  ).toBe("src/app.ts:8–12 · main");
  const text = "original line\n".repeat(500);
  const preview = textComposerPreview(text);
  expect(preview.text?.split("\n")).toHaveLength(120);
  expect(preview.truncated).toBe(true);
  expect(text.split("\n")).toHaveLength(501);
});
