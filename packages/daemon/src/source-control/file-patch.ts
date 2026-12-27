import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
/** Construct a real unified diff for hosts whose API returns versioned file content. */
export async function filePatch(
  path: string,
  oldContent: string | null,
  newContent: string | null,
): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "canvas-provider-diff-"));
  try {
    const oldFile = join(directory, "before"),
      newFile = join(directory, "after");
    await Promise.all([writeFile(oldFile, oldContent ?? ""), writeFile(newFile, newContent ?? "")]);
    let patch: string;
    try {
      patch = (
        await exec(
          "git",
          [
            "diff",
            "--no-index",
            "--no-ext-diff",
            "--no-textconv",
            "--",
            oldContent === null ? "/dev/null" : oldFile,
            newContent === null ? "/dev/null" : newFile,
          ],
          { encoding: "utf8", timeout: 10_000, maxBuffer: 2_000_000 },
        )
      ).stdout;
    } catch (error) {
      const failure = error as { code?: number; stdout?: string };
      if (failure.code !== 1 || typeof failure.stdout !== "string") throw error;
      patch = failure.stdout;
    }
    const oldLabel = oldContent === null ? "/dev/null" : `a/${path}`,
      newLabel = newContent === null ? "/dev/null" : `b/${path}`;
    return patch
      .split("\n")
      .map((line) =>
        line.startsWith("diff --git ")
          ? `diff --git a/${path} b/${path}`
          : line.startsWith("--- ")
            ? `--- ${oldLabel}`
            : line.startsWith("+++ ")
              ? `+++ ${newLabel}`
              : line,
      )
      .join("\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
