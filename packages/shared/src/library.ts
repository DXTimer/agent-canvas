import type { AgentHarness, LibraryMachine, LibrarySource, McpTransport } from "./library-common";
import type { LibraryMcp } from "./library-mcps";
import type {
  LibraryCompositionPreview,
  LibraryPreset,
  LibrarySetup,
} from "./library-compositions";
import type { LibraryManagedSkill, LibrarySkill, LibrarySkillTranslation } from "./library-skills";

export * from "./library-common";
export * from "./library-skills";
export * from "./library-mcps";
export * from "./library-compositions";

export type LibraryPlugin = {
  id: string;
  name: string;
  source: LibrarySource;
  repo: string;
  version: string;
  desc: string;
  skills: string[];
  mcps: string[];
  installed: boolean;
  unbundled?: boolean;
};

export type LibrarySnapshotResponse = {
  machines: LibraryMachine[];
  managedSkills: LibraryManagedSkill[];
  skills: LibrarySkill[];
  mcps: LibraryMcp[];
  setups: LibrarySetup[];
  presets: LibraryPreset[];
  plugins: LibraryPlugin[];
};

export type LibrarySkillImportRequest = {
  sourceVariantId: string;
  /** Required when replacing a different managed revision with the same skill identity. */
  replace?: boolean;
  /** Remove this exact harness placement only after its managed copy is persisted. */
  removeSource?: boolean;
};

export type LibrarySkillSyncRequest = {
  hostId?: string;
  sourceVariantId?: string;
  harness?: AgentHarness;
  scope?: "global" | "project";
  projectPath?: string;
  overwrite?: boolean;
};

export type LibrarySkillTranslateRequest = {
  harness: AgentHarness;
  sourceVariantId?: string;
  targetVariantId?: string;
};

export type LibrarySkillTranslationLinkSyncRequest = {
  sourceVariantId?: string;
  targetVariantId?: string;
};

export type LibraryMcpSyncRequest = {
  hostId?: string;
};

export type LibraryMcpDefinitionRequest = {
  name: string;
  desc?: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  secretReferences?: Record<string, import("./secret-environments").SecretReference>;
  installCommand?: string;
};

export type LibraryMcpActivationRequest = {
  harness: AgentHarness;
  scope?: "global" | "project";
  projectPath?: string;
  enabled?: boolean;
};

/** Update references without reconstructing or discarding harness-specific templates. */
export type LibraryMcpDefinitionUpdateRequest =
  | LibraryMcpDefinitionRequest
  | {
      kind: "references";
      expectedUpdatedAt: string;
      secretReferences: NonNullable<LibraryMcpDefinitionRequest["secretReferences"]>;
    };

export type LibraryMcpYankRequest = {
  mode?: "remove" | "disable";
};

export type LibraryMcpToggleRequest = {
  enabled: boolean;
};

export type LibraryMcpForgetRequest = {
  force?: boolean;
};

export type LibraryTakeUnderManagementRequest = {
  hostId?: string;
  harness?: "claude" | "codex";
  scope?: "global" | "project";
  projectPath?: string;
  includeSkills?: boolean;
  includeMcps?: boolean;
  /** When true, remove verified source placements after importing them. */
  removeSources?: boolean;
};

export type LibraryTakeUnderManagementSummary = {
  importedSkills: number;
  removedSkillPlacements: number;
  importedMcps: number;
  removedMcpPlacements: number;
  skipped: Array<{ kind: "skill" | "mcp"; name: string; reason: string }>;
};

export type LibraryActionResponse = {
  library: LibrarySnapshotResponse;
  managedSkill?: LibraryManagedSkill;
  setup?: LibrarySetup;
  preset?: LibraryPreset;
  preview?: LibraryCompositionPreview;
  translation?: LibrarySkillTranslation;
  takeUnderManagement?: LibraryTakeUnderManagementSummary;
};
