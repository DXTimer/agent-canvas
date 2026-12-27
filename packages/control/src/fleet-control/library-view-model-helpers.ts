import { harnessMeta, type Harness, type NodeState, type Skill } from "../data/library";

export const libraryNodeStateColor: Record<string, string> = {
  synced: "#3fb950",
  drift: "#e3a008",
  missing: "transparent",
};

export function staleTranslationHarnesses(skill: Skill) {
  const stale = new Set<Harness>();
  for (const link of skill.translationLinks ?? []) {
    if (link.status === "clean") continue;
    if (link.status === "source_changed") stale.add(link.targetHarness);
    else if (link.status === "target_changed") stale.add(link.sourceHarness);
    else {
      stale.add(link.sourceHarness);
      stale.add(link.targetHarness);
    }
  }
  return stale;
}

export function libraryHarnessChip(
  harness: Harness,
  monoFont: string,
  options: { stale?: boolean } = {},
) {
  const meta = harnessMeta[harness] ?? {
    mark: harness.slice(0, 2),
    color: "#9b9ba6",
    tint: "#15151a",
    line: "#26262d",
    name: harness,
  };
  return {
    mark: meta.mark,
    name: meta.name,
    stale: !!options.stale,
    staleTitle: options.stale ? `${meta.name} translation needs sync` : "",
    staleStyle:
      "position:absolute; right:-3px; top:-3px; width:7px; height:7px; border-radius:50%; background:#e3a008; border:1px solid #0b0b0d;",
    style: `position:relative; display:inline-flex; width:21px; height:21px; border-radius:6px; align-items:center; justify-content:center; font-family:${monoFont}; font-size:9px; font-weight:700; flex:none; background:${meta.tint}; border:1px solid ${options.stale ? "#5a4a22" : meta.line}; color:${meta.color};`,
  };
}

export function libraryNodeDots(nodeIds: string[], nodes: Record<string, NodeState>) {
  return nodeIds.map((nodeId) => {
    const state = (nodes[nodeId] && nodes[nodeId].state) || "missing";
    return {
      title: nodeId + " — " + (state === "missing" ? "not installed" : state),
      style: `width:8px; height:8px; border-radius:50%; flex:none; box-sizing:border-box; background:${state === "missing" ? "transparent" : libraryNodeStateColor[state]}; border:${state === "missing" ? "1.5px solid #3a3a44" : "none"};`,
    };
  });
}

export function libraryNodeCoverage(nodeIds: string[], nodes: Record<string, NodeState>) {
  let inst = 0;
  let drift = 0;
  for (const nodeId of nodeIds) {
    const state = (nodes[nodeId] && nodes[nodeId].state) || "missing";
    if (state !== "missing") inst++;
    if (state === "drift") drift++;
  }
  return { inst, drift };
}

export function latestSkillTranslation(skill: Skill, harness: Harness) {
  return [...(skill.translations ?? [])]
    .filter((translation) => translation.targetHarness === harness)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
}

export function libraryPlacementPath(item: { scope: string; harnesses?: Harness[] }) {
  const harnesses = item.harnesses ?? [];
  if (harnesses.includes("claude") && harnesses.includes("codex")) {
    return item.scope === "global"
      ? "~/.claude/skills + ~/.agents/skills"
      : "<repo>/.claude/skills + <repo>/.agents/skills";
  }
  if (harnesses.includes("codex")) {
    return item.scope === "global" ? "~/.agents/skills" : "<repo>/.agents/skills";
  }
  return item.scope === "global" ? "~/.claude/skills" : "<repo>/.claude/skills";
}
