import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { renderLibraryMcpPanel } from "./LibraryMcpPanel";
import { LibraryPresetEditorPanel } from "./LibraryPresetEditorPanel";
import { LibrarySetupApplyPanel } from "./LibrarySetupApplyPanel";
import { LibrarySetupComposerPanel } from "./LibrarySetupComposerPanel";
import { LibrarySkillImportPanel } from "./LibrarySkillImportPanel";
import { LibrarySkillInstallPanel } from "./LibrarySkillInstallPanel";
import { renderLibrarySkillsBoardPanel } from "./LibrarySkillsBoard";
import { renderLibraryView } from "./LibraryView";

const noop = () => undefined;

const shell = {
  tab: "skills",
  tabs: [
    { value: "skills", label: "Skills", count: 2 },
    { value: "mcp", label: "MCP servers", count: 1, warning: false },
    { value: "bundles", label: "Presets", count: 0 },
  ],
  selectTab: noop,
  tabSkills: true,
  tabMcp: false,
  tabBundles: false,
  query: "",
  onQueryValue: noop,
  pluginCards: [],
  onOpenPlugins: noop,
  onOpenImport: noop,
  primaryAction: null,
  libraryError: "",
  notice: "",
  importConfig: { open: false },
  detailOpen: false,
  addToBundle: { open: false },
  mcpProject: { open: false },
};

const renderers = {
  renderSkillsBoard: () => "Skill list",
  renderSkillDetail: noop,
  renderMcpBoard: noop,
  renderMcpDetail: noop,
  renderBundles: noop,
  renderBundleDetail: noop,
};

test("the Library is three tabs, with no refresh button and admin behind More", () => {
  const markup = renderToStaticMarkup(renderLibraryView({ lib: shell }, renderers));
  expect(markup).toContain("Library sections");
  expect(markup).toContain("Skills");
  expect(markup).toContain("MCP servers");
  expect(markup).toContain("Presets");
  expect(markup).not.toContain("Bundles");
  expect(markup).not.toContain("Setups");
  expect(markup).not.toContain("Refresh inventory");
  expect(markup).toContain("Skills host");
  expect(markup).toContain("/skills-manager/my-skills");
});

test("skill rows show agents, places and hosts by name, never hashes", () => {
  const markup = renderToStaticMarkup(
    renderLibrarySkillsBoardPanel({
      lib: {
        skillFilters: {
          harness: "all",
          host: "all",
          scope: "all",
          status: "all",
          hosts: [{ value: "host-local", label: "Studio Mac" }],
          onHarnessValue: noop,
          onHostValue: noop,
          onScopeValue: noop,
          onStatusValue: noop,
        },
        skillCards: [
          {
            id: "skill-1",
            name: "Review changes",
            version: "",
            desc: "Reviews a staged diff.",
            availabilityText: "Claude + Codex · Everywhere · Studio Mac",
            harnessChips: [{ name: "Codex", stale: false }],
            note: "available",
            inLibrary: true,
            onOpen: noop,
          },
        ],
      },
      renderSourceIcon: () => "source",
    }),
  );
  expect(markup).toContain("Review changes");
  expect(markup).toContain("Studio Mac");
  expect(markup).toContain("In Library");
  expect(markup).not.toContain("rev ");
});

test("an empty MCP tab says how to add one instead of 'adjust filters'", () => {
  const markup = renderToStaticMarkup(
    renderLibraryMcpPanel({
      lib: {
        restart: { show: false },
        source: "all",
        sourceChips: [{ key: "all", label: "All", onPick: noop }],
        mcpCards: [],
        filtering: false,
        onAddMcp: noop,
        onOpenLibrarySettings: noop,
      },
      renderSourceIcon: () => "source",
    }),
  );
  expect(markup).toContain("No MCP servers yet");
  expect(markup).toContain("Add MCP server");
  expect(markup).not.toContain("Adjust");
});

test("MCP rows describe how a server runs in words", () => {
  const markup = renderToStaticMarkup(
    renderLibraryMcpPanel({
      lib: {
        restart: { show: false },
        source: "all",
        sourceChips: [{ key: "all", label: "All", onPick: noop }],
        mcpCards: [
          {
            id: "mcp-1",
            name: "Browser tools",
            version: "v1.0.0",
            transport: "Local command",
            toolsText: "3 tools",
            desc: "Browser automation tools.",
            coverText: "On 1 of 1 host",
            running: true,
            runningText: "In 1 running session",
            selected: false,
            onOpen: noop,
          },
        ],
      },
      renderSourceIcon: () => "source",
    }),
  );
  expect(markup).toContain("Browser tools");
  expect(markup).toContain("Local command · 3 tools · On 1 of 1 host");
  expect(markup).not.toContain("stdio");
});

test("skill import and install panels show no hashes", () => {
  const markup = renderToStaticMarkup(
    <>
      <LibrarySkillImportPanel
        model={{
          open: true,
          sourceOptions: [{ value: "copy-1", label: "Codex · local · global" }],
          sourceVariantId: "copy-1",
          sourceLabel: "Codex on Studio Mac, everywhere",
          needsReplace: true,
          replace: false,
          removeSource: false,
          busy: false,
          canSubmit: false,
          error: "",
          onSourceValue: noop,
          onReplaceValue: noop,
          onRemoveSourceValue: noop,
          onClose: noop,
          onSubmit: noop,
        }}
      />
      <LibrarySkillInstallPanel
        install={{
          open: true,
          sourceVariantId: "copy-1",
          sourceOptions: [{ value: "copy-1", label: "Codex · local · global" }],
          hostId: "host-local",
          hostOptions: [{ value: "host-local", label: "host-local" }],
          harness: "codex",
          scope: "project",
          projectPath: "/workspace",
          projectOptions: [{ path: "/workspace", label: "Agent Canvas · local" }],
          targetPath: "/workspace/.agents/skills/review",
          existingTarget: "A Codex copy already exists at this destination.",
          overwrite: false,
          busy: false,
          canSubmit: false,
          error: "",
          onSourceValue: noop,
          onHostValue: noop,
          onHarnessValue: noop,
          onScopeValue: noop,
          onProjectValue: noop,
          onOverwriteValue: noop,
          onClose: noop,
          onSubmit: noop,
        }}
      />
    </>,
  );

  expect(markup).toContain("Update the Library copy");
  expect(markup).toContain("Replace the Library&#x27;s copy with this one");
  expect(markup).not.toContain("def5678");
  expect(markup).toContain("Make available on a host");
  expect(markup).toContain("Existing destination");
  expect(markup).toContain("astryx-checkbox-input");
});

test("preset editor and apply forms speak in plain words", () => {
  const preview = {
    changes: [
      {
        action: "add",
        name: "Review changes",
        reason: "not installed",
        item: { kind: "skill", assetId: "skill-1" },
      },
    ],
  };
  const markup = renderToStaticMarkup(
    <>
      <LibraryPresetEditorPanel
        model={{
          open: true,
          editing: false,
          name: "Team essentials",
          desc: "Shared tools",
          color: "#4493f8",
          colors: [{ value: "#4493f8", selected: true, onPick: noop }],
          targetHarness: "codex",
          targetScope: "global",
          skillOptions: [
            {
              id: "skill-1",
              name: "Review changes",
              detail: "Skill",
              selected: true,
              onToggle: noop,
            },
          ],
          mcpOptions: [],
          busy: false,
          error: "",
          canSubmit: true,
          onNameValue: noop,
          onDescValue: noop,
          onColorValue: noop,
          onHarnessValue: noop,
          onScopeValue: noop,
          onClose: noop,
          onSubmit: noop,
          onDelete: null,
        }}
      />
      <LibrarySetupComposerPanel
        model={{
          open: true,
          presetName: "Team essentials",
          hostId: "host-local",
          hostOptions: [{ value: "host-local", label: "host-local", disabled: false }],
          harness: "codex",
          scope: "global",
          projectPath: "",
          projectOptions: [],
          preview,
          busy: false,
          error: "",
          canPreview: true,
          canSave: true,
          canApply: true,
          hasConflicts: false,
          hasMissing: false,
          overwrite: false,
          onOverwriteValue: noop,
          onApply: noop,
          onHostValue: noop,
          onHarnessValue: noop,
          onScopeValue: noop,
          onProjectValue: noop,
          onPreview: noop,
          onSave: noop,
          onClose: noop,
        }}
      />
      <LibrarySetupApplyPanel
        model={{
          open: true,
          name: "Team essentials",
          target: "Codex everywhere on Studio Mac",
          preview,
          overwrite: false,
          hasMissing: false,
          hasConflicts: false,
          busy: false,
          error: "",
          canApply: true,
          onOverwriteValue: noop,
          onApply: noop,
          onClose: noop,
        }}
      />
    </>,
  );

  expect(markup).toContain("New preset");
  expect(markup).toContain("Apply Team essentials to a host");
  expect(markup).toContain("What will change");
  expect(markup).toContain("Will add");
  expect(markup).toContain("Apply Team essentials again");
  expect(markup).not.toContain("Desired-state");
  expect(markup).toContain("astryx-list");
});
