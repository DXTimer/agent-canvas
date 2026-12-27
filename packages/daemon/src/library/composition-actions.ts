import { randomUUID } from "node:crypto";
import type {
  LibraryActionResponse,
  LibraryAssetRef,
  LibraryCompositionChange,
  LibraryCompositionPreview,
  LibraryPreset,
  LibraryPresetRequest,
  LibrarySetup,
  LibrarySetupRequest,
  LibrarySetupTarget,
  LibrarySnapshotResponse,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import { stableId } from "../system/ids";

type CompositionRegistry = {
  listSetups: () => LibrarySetup[];
  getPreset: (id: string) => LibraryPreset | undefined;
  persistSetup: (setup: LibrarySetup) => void;
  persistPreset: (preset: LibraryPreset) => void;
  deletePreset: (id: string) => void;
};

function normalizeItems(items: LibraryAssetRef[]): LibraryAssetRef[] {
  if (!Array.isArray(items)) throw httpError(400, "Composition items must be an array.");
  const normalized = items.map((item) => {
    if ((item?.kind !== "skill" && item?.kind !== "mcp") || !item.assetId?.trim()) {
      throw httpError(400, "Each composition item must reference a skill or MCP asset.");
    }
    return { kind: item.kind, assetId: item.assetId.trim() };
  });
  return normalized.filter(
    (item, index) =>
      normalized.findIndex(
        (candidate) => candidate.kind === item.kind && candidate.assetId === item.assetId,
      ) === index,
  );
}

export function normalizeLibrarySetupTarget(target: LibrarySetupTarget): LibrarySetupTarget {
  if (!target?.hostId?.trim()) throw httpError(400, "A setup host is required.");
  if (target.harness !== "claude" && target.harness !== "codex") {
    throw httpError(400, `Unsupported setup harness: ${String(target.harness)}`);
  }
  if (target.scope !== "global" && target.scope !== "project") {
    throw httpError(400, `Unsupported setup scope: ${String(target.scope)}`);
  }
  if (target.scope === "project" && !target.projectPath?.trim()) {
    throw httpError(400, "A project setup requires a project path.");
  }
  return {
    hostId: target.hostId.trim(),
    harness: target.harness,
    scope: target.scope,
    projectPath: target.scope === "project" ? target.projectPath?.trim() : undefined,
    contextId: target.scope === "project" ? target.contextId?.trim() || undefined : undefined,
  };
}

export function librarySetupTargetKey(target: LibrarySetupTarget) {
  return [
    target.hostId,
    target.harness,
    target.scope,
    target.projectPath ?? "global",
    target.contextId ?? "",
  ].join(":");
}

function sameTarget(left: LibrarySetupTarget, right: LibrarySetupTarget) {
  return librarySetupTargetKey(left) === librarySetupTargetKey(right);
}

export function libraryVariantMatchesTarget(
  variant: { hostId: string; harness: string; scope: string; path?: string; contextId?: string },
  target: LibrarySetupTarget,
) {
  return (
    variant.hostId === target.hostId &&
    variant.harness === target.harness &&
    variant.scope === target.scope &&
    (target.scope === "global" ||
      (target.contextId && variant.contextId === target.contextId) ||
      Boolean(target.projectPath && variant.path?.startsWith(target.projectPath)))
  );
}

function itemName(snapshot: LibrarySnapshotResponse, item: LibraryAssetRef) {
  return item.kind === "skill"
    ? (snapshot.managedSkills.find((asset) => asset.id === item.assetId)?.name ?? item.assetId)
    : (snapshot.mcps.find((mcp) => mcp.id === item.assetId)?.name ?? item.assetId);
}

function desiredChange(
  snapshot: LibrarySnapshotResponse,
  target: LibrarySetupTarget,
  item: LibraryAssetRef,
  applied?: LibrarySetup["appliedItems"][number],
): LibraryCompositionChange {
  if (item.kind === "skill") {
    const asset = snapshot.managedSkills.find((candidate) => candidate.id === item.assetId);
    if (!asset)
      return { item, name: item.assetId, action: "missing", reason: "Skill asset missing" };
    const placements = snapshot.skills
      .filter((skill) => skill.id === asset.skillId)
      .flatMap((skill) => skill.variants)
      .filter((variant) => libraryVariantMatchesTarget(variant, target));
    if (!placements.length) return { item, name: asset.name, action: "add" };
    if (placements.some((placement) => placement.hash === (applied?.revision ?? asset.revision))) {
      return { item, name: asset.name, action: "keep" };
    }
    return {
      item,
      name: asset.name,
      action: "conflict",
      reason: "Target contains a different skill revision",
    };
  }

  const definition = snapshot.mcps.find((candidate) => candidate.id === item.assetId);
  if (!definition)
    return { item, name: item.assetId, action: "missing", reason: "MCP asset missing" };
  const readiness = definition.readiness?.[target.hostId];
  if (readiness?.state === "missing_secrets") {
    return {
      item,
      name: definition.name,
      action: "missing",
      reason: `Bind on ${target.hostId}: ${readiness.missing.join(", ")}`,
    };
  }
  const activations = definition.activations.filter((activation) =>
    libraryVariantMatchesTarget(activation, target),
  );
  if (!activations.length) return { item, name: definition.name, action: "add" };
  if (
    activations.some(
      (activation) =>
        activation.enabled &&
        activation.hash === (applied?.revision ?? definition.definition.version),
    )
  ) {
    return { item, name: definition.name, action: "keep" };
  }
  return {
    item,
    name: definition.name,
    action: "conflict",
    reason: "Target MCP entry is disabled or differs from the managed definition",
  };
}

export function previewLibraryComposition(
  snapshot: LibrarySnapshotResponse,
  request: LibrarySetupRequest,
): LibraryCompositionPreview {
  const target = normalizeLibrarySetupTarget(request.target);
  const items = normalizeItems(request.items);
  const current = (snapshot.setups ?? []).find((setup) => sameTarget(setup.target, target));
  const changes = items.map((item) =>
    desiredChange(
      snapshot,
      target,
      item,
      current?.appliedItems.find(
        (applied) => applied.kind === item.kind && applied.assetId === item.assetId,
      ),
    ),
  );
  for (const applied of current?.appliedItems ?? []) {
    const item: LibraryAssetRef = { kind: applied.kind, assetId: applied.assetId };
    if (
      !items.some((candidate) => candidate.kind === item.kind && candidate.assetId === item.assetId)
    ) {
      changes.push({ item, name: itemName(snapshot, item), action: "remove" });
    }
  }
  return {
    target,
    setupId: current?.id,
    changes,
    canApply: changes.every(
      (change) => change.action !== "missing" && change.action !== "conflict",
    ),
  };
}

export function createLibraryCompositionActions({
  hostId,
  now,
  registry,
  fleetLibrary,
}: {
  hostId: string;
  now: () => string;
  registry: CompositionRegistry;
  fleetLibrary: () => Promise<LibrarySnapshotResponse>;
}) {
  async function previewSetup(request: LibrarySetupRequest): Promise<LibraryActionResponse> {
    const library = await fleetLibrary();
    return { library, preview: previewLibraryComposition(library, request) };
  }

  async function saveSetup(request: LibrarySetupRequest): Promise<LibraryActionResponse> {
    const target = normalizeLibrarySetupTarget(request.target);
    if (target.hostId !== hostId)
      throw httpError(400, "A setup must be stored on its target host.");
    const items = normalizeItems(request.items);
    const existing = registry.listSetups().find((setup) => sameTarget(setup.target, target));
    const timestamp = now();
    const setup: LibrarySetup = {
      id: existing?.id ?? stableId(`library-setup:${librarySetupTargetKey(target)}`),
      name: request.name?.trim() || `${target.harness} ${target.scope}`,
      target,
      items,
      appliedItems: existing?.appliedItems ?? [],
      status: "draft",
      lastAppliedAt: existing?.lastAppliedAt,
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    };
    registry.persistSetup(setup);
    return { library: await fleetLibrary(), setup };
  }

  async function createPreset(request: LibraryPresetRequest): Promise<LibraryActionResponse> {
    const timestamp = now();
    const preset = await presetFromRequest(randomUUID(), undefined, request, timestamp);
    registry.persistPreset(preset);
    return { library: await fleetLibrary(), preset };
  }

  async function updatePreset(
    id: string,
    request: LibraryPresetRequest,
  ): Promise<LibraryActionResponse> {
    const existing = registry.getPreset(id);
    if (!existing) throw httpError(404, `Unknown preset: ${id}`);
    const preset = await presetFromRequest(id, existing, request, now());
    registry.persistPreset(preset);
    return { library: await fleetLibrary(), preset };
  }

  async function presetFromRequest(
    id: string,
    existing: LibraryPreset | undefined,
    request: LibraryPresetRequest,
    timestamp: string,
  ) {
    const name = request.name?.trim();
    if (!name) throw httpError(400, "A preset name is required.");
    const items = normalizeItems(request.items);
    const library = await fleetLibrary();
    const missing = items.filter((item) =>
      item.kind === "skill"
        ? !library.managedSkills.some((asset) => asset.id === item.assetId)
        : !library.mcps.some((mcp) => mcp.id === item.assetId),
    );
    if (missing.length) {
      throw httpError(
        400,
        `Preset references missing Library assets: ${missing.map((item) => item.assetId).join(", ")}`,
      );
    }
    return {
      id,
      ownerHostId: hostId,
      name,
      color: request.color?.trim() || "#4493f8",
      desc: request.desc?.trim() || "",
      items,
      target: request.target,
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    } satisfies LibraryPreset;
  }

  async function deletePreset(id: string): Promise<LibraryActionResponse> {
    if (!registry.getPreset(id)) throw httpError(404, `Unknown preset: ${id}`);
    registry.deletePreset(id);
    return { library: await fleetLibrary() };
  }

  return { previewSetup, saveSetup, createPreset, updatePreset, deletePreset };
}
