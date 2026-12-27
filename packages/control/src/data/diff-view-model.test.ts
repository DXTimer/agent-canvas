import { strict as assert } from "node:assert";
import test from "node:test";

import type { SessionDiffResponse } from "@agent-canvas/shared";

import {
  DIFF_LINE_TONES,
  deriveDiffViewModel,
  formatDiffStat,
  type DiffLineClass,
} from "./diff-view-model";

// A representative multi-file response: one modified file (two line kinds + a
// hunk header), one created file, one binary file, one truncated file, one
// rename. Enough to exercise every mapping branch.
function sampleResponse(): SessionDiffResponse {
  return {
    stats: { filesChanged: 3, additions: 5, deletions: 2 },
    baseRef: "abc123",
    baseKind: "fork",
    files: [
      {
        path: "src/a.ts",
        changeKind: "modified",
        binary: false,
        additions: 2,
        deletions: 2,
        hunks: [
          {
            header: "@@ -1,4 +1,4 @@ fn a()",
            lines: [
              { kind: "context", text: "const x = 1;" },
              { kind: "del", text: "const y = 2;" },
              { kind: "add", text: "const y = 3;" },
              { kind: "meta", text: "\\ No newline at end of file" },
            ],
          },
        ],
      },
      {
        path: "src/new.ts",
        changeKind: "created",
        binary: false,
        additions: 3,
        deletions: 0,
        hunks: [{ header: "@@ -0,0 +1,3 @@", lines: [{ kind: "add", text: "hello" }] }],
      },
      {
        path: "logo.png",
        changeKind: "modified",
        binary: true,
        additions: 0,
        deletions: 0,
        hunks: [],
      },
    ],
  };
}

test("formatDiffStat renders both counts with a real minus sign", () => {
  assert.equal(formatDiffStat(12, 3), "+12 −3");
  assert.equal(formatDiffStat(0, 0), "+0 −0");
});

test("deriveDiffViewModel maps each line kind to its own render class + hunk header to 'hunk'", () => {
  const view = deriveDiffViewModel(sampleResponse());
  assert.equal(view.state, "changes");

  const modified = view.files[0];
  assert.equal(modified.hunks.length, 1);
  const hunk = modified.hunks[0];
  // The `@@` header is carried separately (rendered as its own dim row).
  assert.equal(hunk.headerText, "@@ -1,4 +1,4 @@ fn a()");
  const classes: DiffLineClass[] = hunk.lines.map((l) => l.cls);
  assert.deepEqual(classes, ["context", "del", "add", "meta"]);
  // Text is preserved verbatim (marker already stripped by the parser).
  assert.equal(hunk.lines[2].text, "const y = 3;");
});

test("DIFF_LINE_TONES colors: add green, del red, context muted, meta/hunk dim", () => {
  assert.equal(DIFF_LINE_TONES.add.fg, "#7ee29a");
  assert.ok(DIFF_LINE_TONES.add.bg, "add line has a background wash");
  assert.equal(DIFF_LINE_TONES.del.fg, "#cf6f6a");
  assert.ok(DIFF_LINE_TONES.del.bg, "del line has a background wash");
  // context is muted with no wash; meta + hunk share the dim tone.
  assert.equal(DIFF_LINE_TONES.context.bg, undefined);
  assert.equal(DIFF_LINE_TONES.meta.fg, DIFF_LINE_TONES.hunk.fg);
  assert.notEqual(DIFF_LINE_TONES.context.fg, DIFF_LINE_TONES.meta.fg);
});

test("total + per-file stat labels and base-kind hint", () => {
  const view = deriveDiffViewModel(sampleResponse());
  assert.equal(view.filesChanged, 3);
  assert.equal(view.additions, 5);
  assert.equal(view.deletions, 2);
  assert.equal(view.statLabel, "3 files · +5 −2");
  assert.equal(view.baseLabel, "vs fork point");
  assert.equal(view.files[0].statLabel, "+2 −2");
  assert.equal(view.files[1].statLabel, "+3 −0");
});

test("singular 'file' when exactly one file changed", () => {
  const view = deriveDiffViewModel({
    stats: { filesChanged: 1, additions: 1, deletions: 0 },
    baseKind: "head",
    files: [
      {
        path: "one.ts",
        changeKind: "modified",
        binary: false,
        additions: 1,
        deletions: 0,
        hunks: [{ header: "@@ -1 +1 @@", lines: [{ kind: "add", text: "x" }] }],
      },
    ],
  });
  assert.equal(view.statLabel, "1 file · +1 −0");
  assert.equal(view.baseLabel, "uncommitted");
});

test("binary files carry no line rows (surface shows a 'Binary file' note)", () => {
  const view = deriveDiffViewModel(sampleResponse());
  const binary = view.files[2];
  assert.equal(binary.binary, true);
  assert.deepEqual(binary.hunks, []);
});

test("renamed file keeps oldPath and maps to the 'renamed' change kind", () => {
  const view = deriveDiffViewModel({
    stats: { filesChanged: 1, additions: 0, deletions: 0 },
    baseKind: "default-branch",
    files: [
      {
        path: "src/new-name.ts",
        oldPath: "src/old-name.ts",
        changeKind: "renamed",
        binary: false,
        additions: 0,
        deletions: 0,
        hunks: [],
      },
    ],
  });
  assert.equal(view.baseLabel, "vs default branch");
  assert.equal(view.files[0].changeKind, "renamed");
  assert.equal(view.files[0].oldPath, "src/old-name.ts");
});

test("per-file and overall truncated flags are surfaced", () => {
  const view = deriveDiffViewModel({
    stats: { filesChanged: 1, additions: 1, deletions: 0 },
    baseKind: "fork",
    truncated: true,
    files: [
      {
        path: "big.ts",
        changeKind: "modified",
        binary: false,
        additions: 1,
        deletions: 0,
        truncated: true,
        hunks: [{ header: "@@ -1 +1 @@", lines: [{ kind: "add", text: "x" }] }],
      },
    ],
  });
  assert.equal(view.truncated, true);
  assert.equal(view.files[0].truncated, true);
});

test("empty (git, no changes) -> 'empty' state with no files", () => {
  const view = deriveDiffViewModel({
    stats: { filesChanged: 0, additions: 0, deletions: 0 },
    baseKind: "fork",
    files: [],
  });
  assert.equal(view.state, "empty");
  assert.deepEqual(view.files, []);
  assert.equal(view.statLabel, "0 files · +0 −0");
});

test("notGit -> 'notGit' state, no files, no base label (even if stray files present)", () => {
  const view = deriveDiffViewModel({
    notGit: true,
    stats: { filesChanged: 0, additions: 0, deletions: 0 },
    files: [],
  });
  assert.equal(view.state, "notGit");
  assert.deepEqual(view.files, []);
  assert.equal(view.baseLabel, undefined);
  assert.equal(view.truncated, false);
});
