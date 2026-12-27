/** Reference to an Agent Canvas-owned Library asset, never to a live placement. */
export type LibraryAssetRef = {
  kind: "skill" | "mcp";
  assetId: string;
  /** Optional immutable revision and payload digest required by pinned workflow launches. */
  revision?: string;
  digest?: string;
};

/**
 * Library assets materialized privately for one agent session. `items` is the
 * resolved snapshot sent to the target host; `presetId` is provenance only, so
 * remote launches and later preset edits cannot change a running session.
 */
export type SessionLibraryOverlay = {
  presetId?: string;
  items: LibraryAssetRef[];
};

export type LibraryAppliedAssetRef = LibraryAssetRef & {
  /** Revision/hash verified at the target when this item was last applied. */
  revision: string;
  /** Placement name retained so setup-owned entries remain removable if the asset is unavailable. */
  name: string;
};

export type LibrarySetupTarget = {
  hostId: string;
  harness: "claude" | "codex";
  scope: "global" | "project";
  projectPath?: string;
  contextId?: string;
};

export type LibraryPresetTarget = {
  harness?: "claude" | "codex";
  scope?: "global" | "project";
  projectPath?: string;
};

/** Desired persistent state for one exact harness configuration target. */
export type LibrarySetup = {
  id: string;
  name: string;
  target: LibrarySetupTarget;
  items: LibraryAssetRef[];
  appliedItems: LibraryAppliedAssetRef[];
  status: "draft" | "applied" | "drift";
  lastAppliedAt?: string;
  createdAt: string;
  updatedAt: string;
};

/** Portable bundle of Library references. Presets never duplicate asset contents or secrets. */
export type LibraryPreset = {
  id: string;
  ownerHostId: string;
  name: string;
  color: string;
  desc: string;
  items: LibraryAssetRef[];
  target?: LibraryPresetTarget;
  createdAt: string;
  updatedAt: string;
};

export type LibrarySetupRequest = {
  name?: string;
  target: LibrarySetupTarget;
  items: LibraryAssetRef[];
};

export type LibrarySetupApplyRequest = {
  /** Reject applying a stale editor snapshot after the draft changed. */
  expectedUpdatedAt?: string;
  /** Explicitly replace or remove target entries that differ from the preview baseline. */
  overwriteConflicts?: boolean;
};

export type LibraryPresetRequest = {
  name: string;
  color?: string;
  desc?: string;
  items: LibraryAssetRef[];
  target?: LibraryPresetTarget;
};

export type LibraryCompositionChangeAction = "add" | "remove" | "keep" | "conflict" | "missing";

export type LibraryCompositionChange = {
  item: LibraryAssetRef;
  name: string;
  action: LibraryCompositionChangeAction;
  reason?: string;
};

export type LibraryCompositionPreview = {
  target: LibrarySetupTarget;
  setupId?: string;
  changes: LibraryCompositionChange[];
  canApply: boolean;
};
