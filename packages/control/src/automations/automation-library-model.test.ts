import { expect, test } from "bun:test";
import type { LibraryManagedSkill, LibraryMcp, LibraryPreset } from "@agent-canvas/shared";
import {
  automationLibraryAssets,
  automationLibrarySelection,
  automationBundleIssue,
  automationOptionsForTargetChange,
} from "./automation-library-model";
import {
  withLibraryBundle,
  withoutLibraryOverlayItem,
} from "../fleet-control/library-session-handoff";

const skill: LibraryManagedSkill = {
  id: "review",
  skillId: "review",
  name: "Review",
  desc: "Review changes",
  revision: "1",
  files: ["SKILL.md"],
  ownerHostId: "local",
  sourceVariantIds: [],
  createdAt: "",
  updatedAt: "",
};
const mcp = {
  id: "review",
  name: "Review server",
  desc: "Issues",
  harnesses: ["claude"],
  status: "active",
  nodes: { local: { state: "synced" } },
} as unknown as LibraryMcp;
const bundle: LibraryPreset = {
  id: "bundle",
  name: "Review kit",
  desc: "",
  color: "default",
  ownerHostId: "local",
  createdAt: "",
  updatedAt: "",
  items: [
    { kind: "skill", assetId: skill.id },
    { kind: "mcp", assetId: mcp.id },
  ],
};
const catalog = (
  hostId = "local",
  runtimeAdapter: "claude-code" | "codex-cli" = "claude-code",
  mcps = [mcp],
) => automationLibraryAssets({ hostId, runtimeAdapter, managedSkills: [skill], mcps });

test("skills are harness neutral and host-specific; unavailable choices stay explainable", () => {
  expect(
    catalog("local", "codex-cli").find((asset) => asset.item.kind === "skill")?.unavailable,
  ).toBeUndefined();
  expect(catalog("remote").every((asset) => Boolean(asset.unavailable))).toBe(true);
  expect(
    catalog("local", "codex-cli").find((asset) => asset.item.kind === "mcp")?.unavailable,
  ).toContain("provider");
});

test("target changes preserve attachments but reset provider-specific settings", () => {
  const overlay = { items: bundle.items };
  expect(
    automationOptionsForTargetChange({
      model: "previous",
      runtimeMode: "full-access",
      libraryOverlay: overlay,
    }),
  ).toEqual({ libraryOverlay: overlay });
  expect(automationOptionsForTargetChange({ model: "previous" })).toEqual({});
});

test("bundle attachment preserves kind identities, avoids duplicates and removes one item", () => {
  const overlay = withLibraryBundle({ items: [bundle.items[0]!] }, bundle);
  expect(overlay.items).toEqual(bundle.items);
  expect(withLibraryBundle(overlay, bundle).items).toEqual(bundle.items);
  expect(withoutLibraryOverlayItem(overlay, bundle.items[0]!)?.items).toEqual([bundle.items[1]!]);
  expect(automationLibrarySelection(bundle.items, catalog()).map((asset) => asset.name)).toEqual([
    "Review",
    "Review server",
  ]);
});

test("a bundle cannot hide a missing asset, incompatible harness or missing host secret", () => {
  expect(
    automationBundleIssue(
      { ...bundle, target: { harness: "claude" } },
      catalog("local", "codex-cli"),
      "codex-cli",
    ),
  ).toContain("Claude");
  expect(
    automationBundleIssue(
      { ...bundle, items: [{ kind: "skill", assetId: "deleted" }] },
      catalog(),
      "claude-code",
    ),
  ).toContain("no longer");
  const assets = catalog("local", "claude-code", [
    { ...mcp, readiness: { local: { state: "missing_secrets", missing: ["env:TOKEN"] } } },
  ]);
  expect(automationBundleIssue(bundle, assets, "claude-code")).toContain("Bind 1 required secret");
  expect(automationBundleIssue({ ...bundle, items: [] }, catalog(), "claude-code")).toContain(
    "empty",
  );
});
