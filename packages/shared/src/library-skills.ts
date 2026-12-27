import type {
  AgentHarness,
  LibraryNodeState,
  LibrarySkillVariantSource,
  LibrarySource,
  LibrarySkillVersion,
  LibraryUpdate,
} from "./library-common";

export type LibrarySkillTranslationStatus =
  | "queued"
  | "running"
  | "review_ready"
  | "promoted"
  | "failed";

export type LibrarySkillTranslationLinkStatus =
  | "clean"
  | "source_changed"
  | "target_changed"
  | "both_changed"
  | "missing_target";

export type LibrarySkillVariant = {
  id: string;
  skillId: string;
  name: string;
  harness: AgentHarness;
  source: LibrarySkillVariantSource;
  scope: "global" | "project";
  hostId: string;
  contextId?: string;
  locator: string;
  path?: string;
  registryId?: string;
  version: string;
  hash: string;
  files: string[];
  createdAt: string;
  lastSeenAt: string;
};

export type LibrarySkillTranslationLink = {
  id: string;
  skillId: string;
  sourceVariantId: string;
  targetVariantId: string;
  sourceHarness: AgentHarness;
  targetHarness: AgentHarness;
  hostId: string;
  sourceBaselineHash: string;
  targetBaselineHash: string;
  lastTranslationId?: string;
  status: LibrarySkillTranslationLinkStatus;
  createdAt: string;
  updatedAt: string;
};

export type LibrarySkillTranslation = {
  id: string;
  skillId: string;
  sourceHarness: AgentHarness;
  targetHarness: AgentHarness;
  sourceVariantId?: string;
  targetVariantId?: string;
  hostId: string;
  contextId: string;
  sourcePath: string;
  stagingPath: string;
  targetPath: string;
  sourceHash?: string;
  targetHash?: string;
  outputHash?: string;
  sessionId?: string;
  status: LibrarySkillTranslationStatus;
  error?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  promotedAt?: string;
};

export type LibrarySkill = {
  /**
   * Content identity for this discovered capability revision. Identical copies
   * across hosts/projects share an entry; `variants` retain their locations.
   * Same-name skills with different content remain distinct.
   */
  catalogId: string;
  id: string;
  name: string;
  desc: string;
  source: LibrarySource;
  repo: string | null;
  scope: "global" | "project";
  version: string;
  harnesses: AgentHarness[];
  translatable: AgentHarness[];
  update: LibraryUpdate | null;
  plugin: string | null;
  isNew?: boolean;
  versions: LibrarySkillVersion[];
  files: string[];
  presets: string[];
  nodes: Record<string, LibraryNodeState>;
  variants: LibrarySkillVariant[];
  translationLinks: LibrarySkillTranslationLink[];
  translations: LibrarySkillTranslation[];
};

/** A harness-neutral skill revision stored and owned by Agent Canvas. */
export type LibraryManagedSkill = {
  id: string;
  skillId: string;
  name: string;
  desc: string;
  revision: string;
  files: string[];
  ownerHostId: string;
  sourceVariantIds: string[];
  createdAt: string;
  updatedAt: string;
};
