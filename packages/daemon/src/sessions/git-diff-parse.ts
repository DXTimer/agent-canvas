import type { DiffChangeKind, DiffHunk, DiffLine, SessionDiffFile } from "@agent-canvas/shared";

// Pure parser for `git diff` unified-patch text -> structured per-file entries.
//
// Kept side-effect free (no fs, no child_process) so it is unit-testable against
// representative patch fixtures. The daemon action feeds it the stdout of
// `git diff --find-renames <base> --`; untracked (agent-created) files are added
// by the action separately, since a plain `git diff` never lists them.

type MutableFile = {
  path: string;
  oldPath?: string;
  changeKind?: DiffChangeKind;
  binary: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
};

function stripAB(path: string): string {
  // `--- a/foo` / `+++ b/foo` header path -> `foo`. Leaves already-bare paths
  // (e.g. `/dev/null`, or a path with no a//b/ prefix) untouched.
  if (path.startsWith("a/") || path.startsWith("b/")) return path.slice(2);
  return path;
}

// Best-effort split of a `diff --git a/<x> b/<y>` header (minus the prefix) into
// its two paths. Only a fallback: the `--- `/`+++ ` and `rename from/to` lines
// are preferred when present. Ambiguous for paths containing " b/" but that does
// not occur for the paths we produce/consume here.
function parseDiffGitPaths(rest: string): { a: string; b: string } | null {
  if (!rest.startsWith("a/")) return null;
  const idx = rest.indexOf(" b/");
  if (idx === -1) return null;
  return { a: rest.slice(2, idx), b: rest.slice(idx + 3) };
}

function finalizeFile(file: MutableFile): SessionDiffFile {
  const changeKind: DiffChangeKind = file.changeKind ?? "modified";
  const entry: SessionDiffFile = {
    path: file.path,
    changeKind,
    binary: file.binary,
    additions: file.additions,
    deletions: file.deletions,
    hunks: file.hunks,
  };
  // Only surface oldPath for a genuine rename (where it differs from path).
  if (changeKind === "renamed" && file.oldPath && file.oldPath !== file.path) {
    entry.oldPath = file.oldPath;
  }
  return entry;
}

/**
 * Parse `git diff` unified-patch text into per-file `SessionDiffFile` entries.
 * Handles modified (multi-hunk), created, deleted, renamed, and binary files.
 */
export function parseUnifiedDiff(text: string): SessionDiffFile[] {
  const files: SessionDiffFile[] = [];
  let current: MutableFile | null = null;
  let hunk: DiffHunk | null = null;

  const flush = () => {
    if (current) files.push(finalizeFile(current));
    current = null;
    hunk = null;
  };

  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git ")) {
      flush();
      current = { path: "", binary: false, additions: 0, deletions: 0, hunks: [] };
      const paths = parseDiffGitPaths(line.slice("diff --git ".length));
      if (paths) {
        current.oldPath = paths.a;
        current.path = paths.b;
      }
      continue;
    }
    if (!current) continue; // skip any preamble before the first file header

    // New hunk header — checked before content so a `@@` inside a hunk (which is
    // always prefixed by +/-/space) is never mistaken for a header.
    if (line.startsWith("@@")) {
      hunk = { header: line, lines: [] };
      current.hunks.push(hunk);
      continue;
    }

    // Inside a hunk: every line is content. This ordering is deliberate so that a
    // removed/added source line that itself begins with `--- ` / `+++ ` is scored
    // as content, not re-read as a file header.
    if (hunk) {
      const first = line[0];
      if (first === "+") {
        current.additions += 1;
        hunk.lines.push({ kind: "add", text: line.slice(1) });
      } else if (first === "-") {
        current.deletions += 1;
        hunk.lines.push({ kind: "del", text: line.slice(1) });
      } else if (first === " ") {
        hunk.lines.push({ kind: "context", text: line.slice(1) });
      } else if (first === "\\") {
        // "\ No newline at end of file"
        hunk.lines.push({ kind: "meta", text: line });
      }
      // A trailing empty string (from the final split) or stray blank is ignored.
      continue;
    }

    // Header/metadata region (before the first hunk of this file).
    if (line.startsWith("new file mode")) {
      current.changeKind = "created";
    } else if (line.startsWith("deleted file mode")) {
      current.changeKind = "deleted";
    } else if (line.startsWith("rename from ")) {
      current.oldPath = line.slice("rename from ".length);
      current.changeKind = "renamed";
    } else if (line.startsWith("rename to ")) {
      current.path = line.slice("rename to ".length);
      current.changeKind = "renamed";
    } else if (line.startsWith("copy from ")) {
      current.oldPath = line.slice("copy from ".length);
    } else if (line.startsWith("copy to ")) {
      current.path = line.slice("copy to ".length);
      current.changeKind = "created";
    } else if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) {
      current.binary = true;
    } else if (line.startsWith("--- ")) {
      const p = line.slice(4);
      if (p === "/dev/null") {
        if (!current.changeKind) current.changeKind = "created";
      } else {
        current.oldPath = stripAB(p);
      }
    } else if (line.startsWith("+++ ")) {
      const p = line.slice(4);
      if (p === "/dev/null") {
        current.changeKind = "deleted";
      } else {
        current.path = stripAB(p);
      }
    }
    // `index ..`, `old/new mode`, `similarity index` lines carry nothing we keep.
  }

  flush();
  return files;
}

/**
 * Approximate serialized byte size of a file's hunk content — used by the action
 * to enforce the per-file byte cap without re-serializing to JSON.
 */
export function diffFileByteSize(file: SessionDiffFile): number {
  let bytes = file.path.length + (file.oldPath?.length ?? 0);
  for (const h of file.hunks) {
    bytes += h.header.length;
    for (const l of h.lines) bytes += l.text.length + 1;
  }
  return bytes;
}

/**
 * Cap a single file's hunk/line content at `maxBytes`, dropping lines/hunks past
 * the bound and flagging `truncated`. `additions`/`deletions` keep their true
 * totals (they are informative even when line content is trimmed).
 */
export function boundDiffFile(file: SessionDiffFile, maxBytes: number): SessionDiffFile {
  let bytes = 0;
  const hunks: DiffHunk[] = [];
  let truncated = false;
  for (const h of file.hunks) {
    if (truncated) break;
    const kept: DiffLine[] = [];
    bytes += h.header.length;
    for (const l of h.lines) {
      bytes += l.text.length + 1;
      if (bytes > maxBytes) {
        truncated = true;
        break;
      }
      kept.push(l);
    }
    hunks.push({ header: h.header, lines: kept });
  }
  if (!truncated) return file;
  return { ...file, hunks, truncated: true };
}
