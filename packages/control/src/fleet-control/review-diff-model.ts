import type {
  ReviewLineComment,
  ReviewSnapshot,
  SessionDiffFile,
  ConversationContext,
} from "@agent-canvas/shared";
export type ReviewLine = {
  id: string;
  kind: "header" | "add" | "del" | "context" | "meta";
  text: string;
  oldLine?: number;
  newLine?: number;
  side?: "old" | "new";
  line?: number;
};
export function reviewLines(file: SessionDiffFile): ReviewLine[] {
  return file.hunks.flatMap((hunk, hunkIndex) => {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(hunk.header);
    let oldLine = header ? Number(header[1]) : undefined;
    let newLine = header ? Number(header[2]) : undefined;
    const rows: ReviewLine[] = [{ id: `${hunkIndex}:header`, kind: "header", text: hunk.header }];
    for (const [index, source] of hunk.lines.entries()) {
      const row: ReviewLine = { id: `${hunkIndex}:${index}`, kind: source.kind, text: source.text };
      if (source.kind !== "meta") {
        if (source.kind !== "add" && oldLine !== undefined) row.oldLine = oldLine++;
        if (source.kind !== "del" && newLine !== undefined) row.newLine = newLine++;
        row.side = source.kind === "del" ? "old" : "new";
        row.line = row.side === "old" ? row.oldLine : row.newLine;
      }
      rows.push(row);
    }
    return rows;
  });
}
export function reviewCommentContext(
  snapshot: ReviewSnapshot,
  comment: ReviewLineComment,
): ConversationContext {
  return {
    id: `review:${comment.id}`,
    kind: "review",
    label: `${comment.path}:${comment.line}`,
    path: comment.path,
    revision: snapshot.id,
    startLine: comment.line,
    endLine: comment.line,
    text: `Review snapshot ${snapshot.id}\nBase ${snapshot.baseCommit}\nHead ${snapshot.headCommit}\n${comment.side} side, line ${comment.line}\n\n${comment.body}`,
  };
}
