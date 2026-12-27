import type {
  DiffChangeKind,
  SessionDiffBaseKind,
  SessionDiffResponse,
} from "@agent-canvas/shared";

// Pure mapping SessionDiffResponse -> render-ready view rows for the right-panel
// Diff surface. No React, no css import — the surface consumes this model and
// applies MONO/inline styles from the tone tokens below. Kept side-effect free
// and deterministic (same response in => same view out) so it is safe to
// recompute on every render, to key rows by array index, and to unit-test
// against representative daemon responses.

// Per-line render class. The four `DiffLineKind`s map through unchanged; the
// hunk `@@` header row is classed `hunk` so it can read distinctly (still dim).
export type DiffLineClass = "add" | "del" | "context" | "meta" | "hunk";

export type DiffLineTone = { fg: string; bg?: string };

// class -> colors. add = green fg on a faint green wash, del = red likewise,
// context = muted, meta (\ No newline …) + hunk header = dim. The surface reads
// these to build inline styles; exported so the mapping is directly testable.
export const DIFF_LINE_TONES: Record<DiffLineClass, DiffLineTone> = {
  add: { fg: "#7ee29a", bg: "rgba(63,185,80,.10)" },
  del: { fg: "#cf6f6a", bg: "rgba(248,81,73,.10)" },
  context: { fg: "#8e8e98" },
  meta: { fg: "#6f6f78" },
  hunk: { fg: "#6f6f78", bg: "rgba(68,147,248,.05)" },
};

export type DiffLineRow = { cls: DiffLineClass; text: string };

export type DiffHunkRow = {
  /** The raw `@@ -a,b +c,d @@` header, rendered as its own `hunk`-classed row. */
  headerText: string;
  lines: DiffLineRow[];
};

export type DiffFileRow = {
  path: string;
  /** Previous path — only for renames. */
  oldPath?: string;
  changeKind: DiffChangeKind;
  binary: boolean;
  truncated: boolean;
  additions: number;
  deletions: number;
  /** Per-file counts, e.g. "+12 −3" (always both, U+2212 minus). */
  statLabel: string;
  hunks: DiffHunkRow[];
};

export type DiffViewState = "notGit" | "empty" | "changes";

export type DiffViewModel = {
  state: DiffViewState;
  filesChanged: number;
  additions: number;
  deletions: number;
  /** Header total, e.g. "3 files · +40 −12". */
  statLabel: string;
  /** Hint for the base ref the diff was computed against; absent when notGit. */
  baseLabel?: string;
  truncated: boolean;
  files: DiffFileRow[];
};

const BASE_KIND_LABEL: Record<SessionDiffBaseKind, string> = {
  fork: "vs fork point",
  "default-branch": "vs default branch",
  head: "uncommitted",
};

// "+N −M" with a real minus sign (U+2212) so a 0/0 file still reads as "+0 −0".
export function formatDiffStat(additions: number, deletions: number): string {
  return `+${additions} −${deletions}`;
}

function pluralFiles(n: number): string {
  return `${n} ${n === 1 ? "file" : "files"}`;
}

/**
 * Map a `SessionDiffResponse` into a render-ready `DiffViewModel`.
 *
 * - `notGit` responses collapse to the `notGit` empty state (no files, no base
 *   label) regardless of any stray `files`.
 * - A git context with no changes yields the `empty` state.
 * - Otherwise each file is flattened into hunk-header + line rows; hunk headers
 *   become `hunk`-classed rows and the four line kinds pass through as their own
 *   class. Binary files carry no rows (the surface shows a "Binary file" note).
 */
export function deriveDiffViewModel(response: SessionDiffResponse): DiffViewModel {
  const stats = response.stats ?? { filesChanged: 0, additions: 0, deletions: 0 };
  const totalStatLabel = `${pluralFiles(stats.filesChanged)} · ${formatDiffStat(
    stats.additions,
    stats.deletions,
  )}`;

  if (response.notGit) {
    return {
      state: "notGit",
      filesChanged: 0,
      additions: 0,
      deletions: 0,
      statLabel: totalStatLabel,
      truncated: false,
      files: [],
    };
  }

  const files: DiffFileRow[] = response.files.map((file) => ({
    path: file.path,
    oldPath: file.oldPath,
    changeKind: file.changeKind,
    binary: file.binary,
    truncated: Boolean(file.truncated),
    additions: file.additions,
    deletions: file.deletions,
    statLabel: formatDiffStat(file.additions, file.deletions),
    hunks: file.hunks.map((hunk) => ({
      headerText: hunk.header,
      lines: hunk.lines.map((line) => ({ cls: line.kind, text: line.text })),
    })),
  }));

  const baseLabel = response.baseKind ? BASE_KIND_LABEL[response.baseKind] : undefined;

  return {
    state: files.length === 0 ? "empty" : "changes",
    filesChanged: stats.filesChanged,
    additions: stats.additions,
    deletions: stats.deletions,
    statLabel: totalStatLabel,
    baseLabel,
    truncated: Boolean(response.truncated),
    files,
  };
}
