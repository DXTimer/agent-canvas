import { expect, test } from "bun:test";
import { reviewLines, reviewCommentContext } from "./review-diff-model";
import type { ReviewSnapshot } from "@agent-canvas/shared";
test("review line anchors preserve old and new coordinates across deletion/addition and hunk boundaries", () => {
  const rows = reviewLines({
    path: "a.ts",
    binary: false,
    additions: 2,
    deletions: 1,
    changeKind: "modified",
    hunks: [
      {
        header: "@@ -10,2 +10,3 @@",
        lines: [
          { kind: "del", text: "old" },
          { kind: "add", text: "new" },
          { kind: "add", text: "extra" },
          { kind: "context", text: "end" },
        ],
      },
      { header: "@@ -40 +50 @@", lines: [{ kind: "context", text: "tail" }] },
    ],
  });
  expect(rows[1]).toMatchObject({ side: "old", line: 10, oldLine: 10 });
  expect(rows[2]).toMatchObject({ side: "new", line: 10, newLine: 10 });
  expect(rows[4]).toMatchObject({ oldLine: 11, newLine: 12 });
  expect(rows[6]).toMatchObject({ oldLine: 40, newLine: 50 });
});
test("review context retains exact snapshot revision, side, line and body", () => {
  const snapshot: ReviewSnapshot = {
    id: "revision",
    sessionId: "session",
    scope: "working-tree",
    baseCommit: "base",
    headCommit: "head",
    worktreeTree: "tree",
    createdAt: "today",
    files: [],
    truncated: false,
  };
  const context = reviewCommentContext(snapshot, {
    id: "comment",
    sessionId: "session",
    snapshotId: "revision",
    path: "a.ts",
    side: "old",
    line: 12,
    body: "Keep this behavior",
    createdAt: "today",
  });
  expect(context).toMatchObject({
    kind: "review",
    revision: "revision",
    path: "a.ts",
    startLine: 12,
  });
  expect(context.text).toContain("old side, line 12");
  expect(context.text).toContain("Keep this behavior");
});
