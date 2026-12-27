import type { LibMachine, Mcp, Plugin, Skill } from "../data/library";

export function liveSyncableLibraryNodes(nodes: string[], machines: LibMachine[]) {
  return nodes.filter((nodeId) => {
    const machine = machines.find((candidate) => candidate.id === nodeId);
    return machine && machine.status !== "offline" && machine.status !== "new";
  });
}

export function syncSkillOnNodes(skill: Skill, nodeIds: string[], version: string) {
  for (const nodeId of nodeIds) {
    skill.nodes[nodeId] = { state: "synced", ver: version };
  }
}

export function installSkillOnNode(skill: Skill, nodeId: string, version: string) {
  skill.nodes[nodeId] = { state: "synced", ver: version };
}

export function pullSkillUpdate(skill: Skill) {
  if (!skill.update) return;
  const nextVersion = skill.update.ver;
  const previousPass = skill.versions[0] ? skill.versions[0].pass : 80;
  skill.versions.unshift({
    ver: nextVersion,
    pass: previousPass != null ? Math.min(99, previousPass + 3) : 84,
  });
  skill.version = nextVersion;
  skill.update = null;
  for (const nodeId of Object.keys(skill.nodes)) {
    if (skill.nodes[nodeId].state === "synced") skill.nodes[nodeId].ver = nextVersion;
    else if (skill.nodes[nodeId].state === "drift") {
      skill.nodes[nodeId] = { state: "drift", ver: skill.nodes[nodeId].ver };
    }
  }
}

export function promoteSkillVersion(skill: Skill, version: string) {
  skill.version = version;
}

export function syncMcpOnNodes(mcp: Mcp, nodeIds: string[]) {
  for (const nodeId of nodeIds) {
    mcp.nodes[nodeId] = { state: "synced", ver: mcp.version };
  }
}

export function installMcpOnNode(mcp: Mcp, nodeId: string) {
  mcp.nodes[nodeId] = { state: "synced", ver: mcp.version };
}

export function markMcpRestarted(mcp: Mcp) {
  mcp.needsRestart = false;
}

export function unbundlePlugin(plugin: Plugin) {
  plugin.unbundled = true;
}
