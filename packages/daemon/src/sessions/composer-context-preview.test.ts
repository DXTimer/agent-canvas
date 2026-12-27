import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { catalogSkillPreview, workspaceContextPreview } from "./composer-context-preview";

test("context previews read actual files, folder names and catalog skill instructions", async () => {
  const root = await mkdtemp(join(tmpdir(), "canvas-context-preview-"));
  try {
    await mkdir(join(root, "src"));
    await mkdir(join(root, "skill"));
    await writeFile(join(root, "src/app.ts"), "export const value = 42;\n");
    await writeFile(join(root, "skill/SKILL.md"), "# Design\n\nKeep controls compact.");
    expect(await workspaceContextPreview(root, "src/app.ts")).toMatchObject({
      kind: "text",
      text: "export const value = 42;\n",
      truncated: false,
    });
    expect(await workspaceContextPreview(root, "src/")).toMatchObject({
      kind: "directory",
      text: "app.ts",
    });
    expect(await catalogSkillPreview("skill", root)).toMatchObject({
      kind: "text",
      text: "# Design\n\nKeep controls compact.",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("workspace previews reject traversal, absolute paths and symlinks outside the checkout", async () => {
  const root = await mkdtemp(join(tmpdir(), "canvas-context-boundary-"));
  const outside = await mkdtemp(join(tmpdir(), "canvas-context-outside-"));
  try {
    await writeFile(join(outside, "private.txt"), "outside workspace");
    await symlink(outside, join(root, "escape"));
    await expect(workspaceContextPreview(root, join(outside, "private.txt"))).rejects.toMatchObject(
      { status: 400 },
    );
    await expect(
      workspaceContextPreview(root, `../${outside.split("/").at(-1)}/private.txt`),
    ).rejects.toMatchObject({ status: 403 });
    await expect(workspaceContextPreview(root, "escape/private.txt")).rejects.toMatchObject({
      status: 403,
    });
    await expect(workspaceContextPreview(root, "missing.txt")).rejects.toMatchObject({
      status: 404,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("previews bound actual file reads, handle UTF-8 boundaries and identify binary content", async () => {
  const root = await mkdtemp(join(tmpdir(), "canvas-context-limits-"));
  try {
    await writeFile(join(root, "large.txt"), "a".repeat(32 * 1024 - 1) + "✨" + "b".repeat(1024));
    const large = await workspaceContextPreview(root, "large.txt");
    expect(large.kind).toBe("text");
    expect(large.text).toBe("a".repeat(32 * 1024 - 1));
    expect(large.truncated).toBe(true);
    await writeFile(join(root, "lines.txt"), "line\n".repeat(500));
    const lines = await workspaceContextPreview(root, "lines.txt");
    expect(lines.text?.split("\n")).toHaveLength(120);
    expect(lines.truncated).toBe(true);
    await writeFile(join(root, "binary"), Buffer.from([0, 1, 2, 3]));
    expect(await workspaceContextPreview(root, "binary")).toMatchObject({
      kind: "unavailable",
      message: "This is a binary file.",
    });
    await writeFile(join(root, "empty.txt"), "");
    expect(await workspaceContextPreview(root, "empty.txt")).toMatchObject({
      kind: "text",
      text: "",
      sizeBytes: 0,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
