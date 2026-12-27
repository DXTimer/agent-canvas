import type {
  LibraryManagedSkill,
  LibraryPreset,
  LibrarySetup,
  LibraryMcp,
  LibraryNodeState,
  LibrarySnapshotResponse,
} from "@agent-canvas/shared";
import { uniqById } from "../system/collections";
import { isNewerMcpDefinition } from "./mcp-portable-payload";
import { mergeSkillCatalog } from "./skill-catalog";

export function mergeLibrarySnapshots(
  snapshots: LibrarySnapshotResponse[],
): LibrarySnapshotResponse {
  const machines = uniqById(snapshots.flatMap((snapshot) => snapshot.machines));
  const skills = mergeSkillCatalog(snapshots.flatMap((snapshot) => snapshot.skills));
  const managedSkills = new Map<string, LibraryManagedSkill>();
  const setups = new Map<string, LibrarySetup>();
  const presets = new Map<string, LibraryPreset>();
  const mcps = new Map<string, LibraryMcp>();
  for (const snapshot of snapshots) {
    for (const managedSkill of snapshot.managedSkills ?? []) {
      const existing = managedSkills.get(managedSkill.id);
      if (!existing || existing.updatedAt < managedSkill.updatedAt) {
        managedSkills.set(managedSkill.id, managedSkill);
      }
    }
    for (const setup of snapshot.setups ?? []) {
      const existing = setups.get(setup.id);
      if (!existing || existing.updatedAt < setup.updatedAt) setups.set(setup.id, setup);
    }
    for (const preset of snapshot.presets ?? []) {
      const existing = presets.get(preset.id);
      if (!existing || existing.updatedAt < preset.updatedAt) presets.set(preset.id, preset);
    }
    for (const mcp of snapshot.mcps) {
      const existing = mcps.get(mcp.id);
      if (!existing) {
        mcps.set(mcp.id, { ...mcp, nodes: { ...mcp.nodes } });
        continue;
      }
      if (isNewerMcpDefinition(mcp.definition, existing.definition)) {
        existing.name = mcp.name;
        existing.desc = mcp.desc;
        existing.transport = mcp.transport;
        existing.source = mcp.source;
        existing.repo = mcp.repo;
        existing.version = mcp.version;
        existing.update = mcp.update;
        existing.plugin = mcp.plugin;
        existing.definition = mcp.definition;
      }
      existing.harnesses = [...new Set(existing.harnesses.concat(mcp.harnesses))];
      existing.definitionHostIds = [
        ...new Set([...(existing.definitionHostIds ?? []), ...(mcp.definitionHostIds ?? [])]),
      ];
      existing.readiness = { ...(existing.readiness ?? {}), ...(mcp.readiness ?? {}) };
      existing.env = [...new Set(existing.env.concat(mcp.env))].sort();
      existing.nodes = { ...existing.nodes, ...mcp.nodes };
      existing.activations = [
        ...(existing.activations ?? []),
        ...(mcp.activations ?? []).filter(
          (activation) => !(existing.activations ?? []).some((item) => item.id === activation.id),
        ),
      ];
      existing.status =
        existing.status === "invalid" || mcp.status === "invalid"
          ? "invalid"
          : existing.status === "drift" || mcp.status === "drift"
            ? "drift"
            : existing.status === "active" || mcp.status === "active"
              ? "active"
              : existing.status === "disabled" || mcp.status === "disabled"
                ? "disabled"
                : "registry_only";
      existing.variants = [
        ...(existing.variants ?? []),
        ...(mcp.variants ?? []).filter(
          (variant) => !(existing.variants ?? []).some((item) => item.id === variant.id),
        ),
      ];
      existing.needsRestart = existing.needsRestart || mcp.needsRestart;
      existing.runningIn += mcp.runningIn;
    }
  }
  for (const mcp of mcps.values()) {
    for (const machine of machines) {
      mcp.nodes[machine.id] ??= { state: "missing" } satisfies LibraryNodeState;
      mcp.readiness ??= {};
      const requiredSlots = (mcp.definition.secretRequirements ?? []).map(
        (requirement) => requirement.id,
      );
      mcp.readiness[machine.id] ??= {
        state: requiredSlots.length ? "missing_secrets" : "ready",
        missing: requiredSlots,
      };
    }
  }
  return {
    machines,
    managedSkills: [...managedSkills.values()].sort((a, b) => a.name.localeCompare(b.name)),
    skills,
    mcps: [...mcps.values()].sort((a, b) => a.name.localeCompare(b.name)),
    setups: [...setups.values()].sort((a, b) => a.name.localeCompare(b.name)),
    presets: [...presets.values()].sort((a, b) => a.name.localeCompare(b.name)),
    plugins: [],
  };
}
