import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findCodexPtySessionReference } from "./codex-session-discovery";

test("PTY identity comes from its own runtime home and refuses ambiguous references", () => {
  const root = mkdtempSync(join(tmpdir(), "codex-native-reference-"));
  try {
    const id = "01a10682-07ed-74e2-9393-9b93b43df17d";
    const otherId = "01a10682-07ed-74e2-9393-9b93b43df17e";
    const first = join(root, "first");
    const second = join(root, "second");
    const references = (home: string) => join(home, "tui-thread-reference-capabilities");
    mkdirSync(references(first), { recursive: true });
    mkdirSync(references(second), { recursive: true });
    writeFileSync(join(references(first), id), "contents are not read");
    writeFileSync(join(references(second), otherId), "contents are not read");
    writeFileSync(join(references(first), "unrelated"), "ignored");
    expect(findCodexPtySessionReference(undefined)).toBe("");
    expect(findCodexPtySessionReference(root)).toBe("");
    expect(findCodexPtySessionReference(first)).toBe(id);
    expect(findCodexPtySessionReference(second)).toBe(otherId);
    writeFileSync(join(references(first), otherId), "contents are not read");
    expect(findCodexPtySessionReference(first)).toBe("");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
