import React from "react";
import { CodeView } from "@pierre/diffs/react";
import { parsePatchFiles } from "@pierre/diffs";
import type { CodeViewItem, SelectedLineRange } from "@pierre/diffs";
import { useTheme } from "@astryxdesign/core/theme";
import { Button } from "@astryxdesign/core/Button";
import { Text } from "@astryxdesign/core/Text";
import { VStack } from "@astryxdesign/core/Stack";
import type { SessionDiffFile } from "@agent-canvas/shared";
import { reviewLines, type ReviewLine } from "./review-diff-model";

const DIFF_THEME = `
[data-diffs-header], [data-diff], [data-file], [data-virtualizer-buffer] {
  --diffs-header-font-family: var(--font-family-body);
  --diffs-font-family: var(--font-family-code);
  --diffs-bg: var(--color-background-surface) !important;
  --diffs-light-bg: var(--color-background-surface) !important;
  --diffs-dark-bg: var(--color-background-surface) !important;
  --diffs-bg-context-override: var(--color-background-surface);
  --diffs-bg-hover-override: var(--color-background-muted);
  --diffs-bg-separator-override: var(--color-background-muted);
  --diffs-bg-addition-override: var(--color-success-muted);
  --diffs-bg-addition-number-override: var(--color-success-muted);
  --diffs-bg-deletion-override: var(--color-error-muted);
  --diffs-bg-deletion-number-override: var(--color-error-muted);
}
[data-diffs-header] { font-size: var(--text-supporting-size); padding-inline: var(--spacing-2); }
[data-line], [data-column-number] { font-size: var(--text-supporting-size); }
`;
export function reviewFilePatch(file: SessionDiffFile): string {
  const old = `a/${file.oldPath ?? file.path}`;
  const next = `b/${file.path}`;
  return [
    `diff --git ${JSON.stringify(old)} ${JSON.stringify(next)}`,
    ...(file.changeKind === "created"
      ? ["new file mode 100644"]
      : file.changeKind === "deleted"
        ? ["deleted file mode 100644"]
        : []),
    `--- ${file.changeKind === "created" ? "/dev/null" : JSON.stringify(old)}`,
    `+++ ${file.changeKind === "deleted" ? "/dev/null" : JSON.stringify(next)}`,
    ...file.hunks.flatMap((hunk) => [
      hunk.header,
      ...hunk.lines.map(
        (line) =>
          `${line.kind === "add" ? "+" : line.kind === "del" ? "-" : line.kind === "context" ? " " : ""}${line.text}`,
      ),
    ]),
    "",
  ].join("\n");
}
export function ReviewCodeView({
  file,
  selected,
  onSelect,
}: {
  file: SessionDiffFile;
  selected?: { side: "old" | "new"; line: number };
  onSelect: (line: ReviewLine) => void;
}) {
  const theme = useTheme();
  const [split, setSplit] = React.useState(false);
  const items = React.useMemo<CodeViewItem[]>(() => {
    try {
      return parsePatchFiles(reviewFilePatch(file))
        .flatMap((patch) => patch.files)
        .map((fileDiff) => ({ id: file.path, type: "diff", fileDiff }));
    } catch {
      return [];
    }
  }, [file]);
  const select = (range: SelectedLineRange | null) => {
    if (!range) return;
    const side = (range.endSide ?? range.side) === "deletions" ? "old" : "new";
    const line = reviewLines(file).find(
      (candidate) => candidate.side === side && candidate.line === range.end,
    );
    if (line) onSelect(line);
  };
  if (file.binary) return <Text type="supporting">Binary file · no line comments available</Text>;
  if (!items.length) return <Text type="supporting">No renderable line changes.</Text>;
  return (
    <VStack gap={0} style={{ minHeight: "calc(var(--spacing-12) * 3)", flex: 1 }}>
      <VStack padding={3} style={{ paddingBlock: "var(--spacing-1)" }}>
        <Text type="supporting" color="secondary">
          Select a line number to leave feedback.
        </Text>
      </VStack>
      <CodeView
        items={items}
        disableWorkerPool
        style={{ height: "100%", minHeight: 0, flex: 1, overflow: "auto" }}
        selectedLines={
          selected
            ? {
                id: file.path,
                range: {
                  start: selected.line,
                  end: selected.line,
                  side: selected.side === "old" ? "deletions" : "additions",
                },
              }
            : null
        }
        onSelectedLinesChange={(selection) => select(selection?.range ?? null)}
        options={{
          diffStyle: split ? "split" : "unified",
          lineDiffType: "none",
          overflow: "scroll",
          theme: theme.mode === "dark" ? "pierre-dark" : "pierre-light",
          themeType: theme.mode,
          enableLineSelection: true,
          enableGutterUtility: true,
          onGutterUtilityClick: select,
          unsafeCSS: DIFF_THEME,
          stickyHeaders: true,
          itemMetrics: {
            diffHeaderHeight: 32,
            hunkSeparatorHeight: 24,
            paddingTop: 0,
            paddingBottom: 8,
            spacing: 0,
          },
          layout: { paddingTop: 0, paddingBottom: 0, gap: 0 },
        }}
        renderHeaderMetadata={() => (
          <Button
            label={split ? "Unified" : "Split"}
            variant="ghost"
            size="sm"
            onClick={() => setSplit((value) => !value)}
          />
        )}
      />
    </VStack>
  );
}
