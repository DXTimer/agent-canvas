import type { SessionDiffFile } from "./index";

export type ReviewScope = "working-tree" | "branch" | "turn";
export interface ReviewCheckpoint {
  id: string;
  sessionId: string;
  turnId: string;
  phase: "before" | "after" | "restore-backup";
  commit: string;
  tree: string;
  indexTree: string;
  head: string | null;
  createdAt: string;
}
export interface ReviewSnapshot {
  id: string;
  sessionId: string;
  scope: ReviewScope;
  baseCommit: string;
  headCommit: string;
  worktreeTree: string;
  createdAt: string;
  files: SessionDiffFile[];
  truncated: boolean;
}
export interface ReviewLineComment {
  id: string;
  sessionId: string;
  snapshotId: string;
  path: string;
  side: "old" | "new";
  line: number;
  body: string;
  createdAt: string;
}
export interface ReviewDiffInput {
  sessionId: string;
  scope: ReviewScope;
  baseRef?: string;
  beforeCheckpointId?: string;
  afterCheckpointId?: string;
}
export interface ReviewRestoreInput {
  sessionId: string;
  checkpointId: string;
  /** Optimistic guard from the snapshot the user reviewed. */
  expectedWorktreeTree: string;
}
