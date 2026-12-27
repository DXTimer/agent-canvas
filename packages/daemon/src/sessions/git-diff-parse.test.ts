import { expect, test } from "bun:test";
import { boundDiffFile, parseUnifiedDiff } from "./git-diff-parse";

// A representative multi-file `git diff` covering every changeKind the parser
// must classify: a modified file with two hunks, a created file (ending without
// a trailing newline), a deleted file, a rename with a content edit, and a
// binary file.
const SAMPLE = `diff --git a/modified.txt b/modified.txt
index e69de29..4b825dc 100644
--- a/modified.txt
+++ b/modified.txt
@@ -1,3 +1,4 @@
 alpha
-beta
+beta-changed
+gamma
 delta
@@ -10,2 +11,3 @@ section header
 kilo
+lima
 mike
diff --git a/created.txt b/created.txt
new file mode 100644
index 0000000..d00491f
--- /dev/null
+++ b/created.txt
@@ -0,0 +1,2 @@
+first
+second
\\ No newline at end of file
diff --git a/deleted.txt b/deleted.txt
deleted file mode 100644
index 190a180..0000000
--- a/deleted.txt
+++ /dev/null
@@ -1,2 +0,0 @@
-gone1
-gone2
diff --git a/old-name.txt b/new-name.txt
similarity index 87%
rename from old-name.txt
rename to new-name.txt
index 1234567..89abcde 100644
--- a/old-name.txt
+++ b/new-name.txt
@@ -1,2 +1,2 @@
 keep
-oldline
+newline
diff --git a/image.png b/image.png
index 1111111..2222222 100644
Binary files a/image.png and b/image.png differ
`;

test("parseUnifiedDiff classifies every changeKind with correct counts", () => {
  const files = parseUnifiedDiff(SAMPLE);
  expect(files.map((f) => f.path)).toEqual([
    "modified.txt",
    "created.txt",
    "deleted.txt",
    "new-name.txt",
    "image.png",
  ]);

  const modified = files[0];
  expect(modified.changeKind).toBe("modified");
  expect(modified.binary).toBe(false);
  expect(modified.oldPath).toBeUndefined();
  expect(modified.hunks).toHaveLength(2);
  expect(modified.additions).toBe(3); // beta-changed, gamma, lima
  expect(modified.deletions).toBe(1); // beta
  expect(modified.hunks[1].header).toBe("@@ -10,2 +11,3 @@ section header");
  // Content lines are stripped of their leading marker.
  expect(modified.hunks[0].lines[0]).toEqual({ kind: "context", text: "alpha" });
  expect(modified.hunks[0].lines[1]).toEqual({ kind: "del", text: "beta" });
  expect(modified.hunks[0].lines[2]).toEqual({ kind: "add", text: "beta-changed" });

  const created = files[1];
  expect(created.changeKind).toBe("created");
  expect(created.additions).toBe(2);
  expect(created.deletions).toBe(0);
  // The "\ No newline at end of file" marker is kept as a meta line, not scored.
  expect(created.hunks[0].lines.some((l) => l.kind === "meta")).toBe(true);

  const deleted = files[2];
  expect(deleted.changeKind).toBe("deleted");
  expect(deleted.additions).toBe(0);
  expect(deleted.deletions).toBe(2);

  const renamed = files[3];
  expect(renamed.changeKind).toBe("renamed");
  expect(renamed.oldPath).toBe("old-name.txt");
  expect(renamed.path).toBe("new-name.txt");
  expect(renamed.additions).toBe(1);
  expect(renamed.deletions).toBe(1);

  const binary = files[4];
  expect(binary.changeKind).toBe("modified");
  expect(binary.binary).toBe(true);
  expect(binary.hunks).toHaveLength(0);
  expect(binary.additions).toBe(0);
  expect(binary.deletions).toBe(0);
});

test("parseUnifiedDiff does not mistake in-hunk +++/--- lines for file headers", () => {
  // A hunk whose removed/added content itself begins with --- / +++ (e.g. editing
  // a markdown horizontal rule) must stay a single file with those scored as
  // content, not spawn phantom files.
  const patch = `diff --git a/doc.md b/doc.md
index aaa..bbb 100644
--- a/doc.md
+++ b/doc.md
@@ -1,2 +1,2 @@
---- old rule
+++ new rule
`;
  const files = parseUnifiedDiff(patch);
  expect(files).toHaveLength(1);
  expect(files[0].path).toBe("doc.md");
  expect(files[0].deletions).toBe(1);
  expect(files[0].additions).toBe(1);
  // The leading diff marker is stripped; the remaining `---`/`++` stays content.
  expect(files[0].hunks[0].lines[0]).toEqual({ kind: "del", text: "--- old rule" });
  expect(files[0].hunks[0].lines[1]).toEqual({ kind: "add", text: "++ new rule" });
});

test("boundDiffFile caps line content and flags truncation", () => {
  const [file] = parseUnifiedDiff(`diff --git a/big.txt b/big.txt
--- a/big.txt
+++ b/big.txt
@@ -0,0 +1,3 @@
+aaaaaaaaaa
+bbbbbbbbbb
+cccccccccc
`);
  const bounded = boundDiffFile(file, 12);
  expect(bounded.truncated).toBe(true);
  // additions keep their true total even though lines were dropped.
  expect(bounded.additions).toBe(3);
  const kept = bounded.hunks.reduce((n, h) => n + h.lines.length, 0);
  expect(kept).toBeLessThan(3);
  // An unbounded file is returned unchanged (no truncated flag).
  expect(boundDiffFile(file, 10_000).truncated).toBeUndefined();
});
