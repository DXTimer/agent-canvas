import {
  sourceMeta,
  type Harness,
  type Mcp,
  type NodeState,
  type Plugin,
  type Skill,
} from "../data/library";
import type { LibraryManagedSkill } from "@agent-canvas/shared";
import type { State } from "./types";
import { libraryVersionLabel, mcpTransportLabel } from "./library-labels";
import { skillAvailabilityLabel } from "./library-skill-availability";
import { managedSkillForCatalog } from "./library-asset-hosts";

type Coverage = {
  inst: number;
  drift: number;
};

type SelectEvent = { target: { value: string } };

type LibraryBoardModelOptions = {
  state: State;
  skills: Skill[];
  managedSkills: LibraryManagedSkill[];
  mcps: Mcp[];
  plugins: Plugin[];
  nodeCount: number;
  cover: (nodes: Record<string, NodeState>) => Coverage;
  dotsFor: (nodes: Record<string, NodeState>) => unknown[];
  staleHarnessesFor: (skill: Skill) => Set<Harness>;
  chip: (harness: Harness, options?: { stale?: boolean }) => unknown;
  setLibSource: (source: State["libSource"]) => void;
  setState: (update: Partial<State>) => void;
  openLibDetail: (id: string) => void;
  /** A host's name for display; ids never reach the page. */
  hostName?: (hostId: string) => string;
};

export function buildLibraryBoardModel({
  state,
  skills,
  managedSkills,
  mcps,
  plugins,
  nodeCount,
  cover,
  dotsFor,
  staleHarnessesFor,
  chip,
  setLibSource,
  setState,
  openLibDetail,
  hostName = (hostId) => hostId,
}: LibraryBoardModelOptions) {
  const query = (state.libQuery || "").toLowerCase().trim();
  const source = state.libSource || "all";
  const matchItem = (item: { source: string; name: string; desc: string }) =>
    (source === "all" || item.source === source) &&
    (!query || item.name.toLowerCase().includes(query) || item.desc.toLowerCase().includes(query));

  const skillCards = skills
    .filter(matchItem)
    .filter(
      (skill) =>
        (state.libHarness === "all" && state.libHost === "all" && state.libScope === "all") ||
        skill.variants.some(
          (variant) =>
            (state.libHarness === "all" || variant.harness === state.libHarness) &&
            (state.libHost === "all" || variant.hostId === state.libHost) &&
            (state.libScope === "all" || variant.scope === state.libScope),
        ),
    )
    .filter((skill) => {
      if (state.libStatus === "all") return true;
      const needsAttention =
        staleHarnessesFor(skill).size > 0 ||
        Object.values(skill.nodes).some((node) => node.state === "drift");
      return state.libStatus === "attention"
        ? needsAttention
        : skill.source === "local" && !skill.plugin;
    })
    .map((skill) => {
      const managed = managedSkillForCatalog(skill, managedSkills);
      const coverage = cover(skill.nodes);
      const staleHarnesses = staleHarnessesFor(skill);
      const hasTranslationDrift = staleHarnesses.size > 0;
      const selected = skill.catalogId === state.libSel;
      let note = "available";
      let noteColor = "#7ee29a";
      if (hasTranslationDrift) {
        note = "sync needed";
        noteColor = "#e8c06a";
      } else if (coverage.drift) {
        note = "drift →";
        noteColor = "#e8c06a";
      }
      const harnessNames = skill.harnesses
        .map((harness) =>
          harness === "claude" ? "Claude" : harness === "codex" ? "Codex" : harness,
        )
        .join(" + ");
      const projectVariant = skill.variants.find((variant) => variant.scope === "project");
      const hostNames = [
        ...new Set(skill.variants.map((variant) => hostName(variant.hostId))),
      ].join(", ");
      return {
        id: skill.catalogId,
        skillId: skill.id,
        name: skill.name,
        desc: skill.desc,
        version: libraryVersionLabel(skill.version),
        sourceLabel: sourceMeta[skill.source].label,
        isGithub: skill.source === "github",
        isMarket: skill.source === "marketplace",
        isLocal: skill.source === "local",
        harnessChips: skill.harnesses.map((harness) =>
          chip(harness, { stale: staleHarnesses.has(harness) }),
        ),
        dots: dotsFor(skill.nodes),
        availabilityText:
          managed && !skill.variants.length
            ? `In the Library · ${hostName(managed.ownerHostId)}`
            : `${harnessNames || "Unknown agent"} · ${skillAvailabilityLabel(skill)} · ${hostNames || "Unknown host"}${skill.variants.length > 1 ? ` · ${skill.variants.length} locations` : ""}`,
        inLibrary: Boolean(managed),
        coverText: projectVariant?.path ?? skill.variants[0]?.path ?? "",
        coverColor: coverage.drift ? "#e8c06a" : "#6f6f78",
        hasUpdate: !!skill.update,
        isNew: !!skill.isNew,
        isAB: skill.versions.length > 1,
        hasPlugin: !!skill.plugin,
        pluginName: skill.plugin || "",
        note,
        noteColor,
        selected,
        onOpen: () => openLibDetail(skill.catalogId),
      };
    });

  const skillFilters = {
    harness: state.libHarness,
    host: state.libHost,
    scope: state.libScope,
    status: state.libStatus,
    hosts: [
      ...new Set(skills.flatMap((skill) => skill.variants.map((variant) => variant.hostId))),
    ].map((hostId) => ({ value: hostId, label: hostName(hostId) })),
    onHarness: (event: SelectEvent) =>
      setState({ libHarness: event.target.value as State["libHarness"] }),
    onHarnessValue: (value: string) => setState({ libHarness: value as State["libHarness"] }),
    onHost: (event: SelectEvent) => setState({ libHost: event.target.value }),
    onHostValue: (value: string) => setState({ libHost: value }),
    onScope: (event: SelectEvent) =>
      setState({ libScope: event.target.value as State["libScope"] }),
    onScopeValue: (value: string) => setState({ libScope: value as State["libScope"] }),
    onStatus: (event: SelectEvent) =>
      setState({ libStatus: event.target.value as State["libStatus"] }),
    onStatusValue: (value: string) => setState({ libStatus: value as State["libStatus"] }),
  };

  const mcpCards = mcps.filter(matchItem).map((mcp) => {
    const coverage = cover(mcp.nodes);
    const selected = mcp.id === state.libSel;
    return {
      id: mcp.id,
      name: mcp.name,
      desc: mcp.desc,
      version: libraryVersionLabel(mcp.version),
      sourceLabel: sourceMeta[mcp.source].label,
      isGithub: mcp.source === "github",
      isMarket: mcp.source === "marketplace",
      isLocal: mcp.source === "local",
      transport: mcpTransportLabel(mcp.transport),
      toolsText: mcp.tools ? `${mcp.tools} tool${mcp.tools === 1 ? "" : "s"}` : "",
      dots: dotsFor(mcp.nodes),
      coverText: `On ${coverage.inst} of ${nodeCount} host${nodeCount === 1 ? "" : "s"}`,
      coverColor: coverage.drift ? "#e8c06a" : coverage.inst === nodeCount ? "#7ee29a" : "#9b9ba6",
      hasUpdate: !!mcp.update,
      hasPlugin: !!mcp.plugin,
      pluginName: mcp.plugin || "",
      runningText:
        mcp.runningIn > 0
          ? `In ${mcp.runningIn} running session${mcp.runningIn === 1 ? "" : "s"}`
          : "Not in use",
      running: mcp.runningIn > 0,
      needsRestart: mcp.needsRestart,
      selected,
      onOpen: () => openLibDetail(mcp.id),
    };
  });

  const sourceChips = (["all", "github", "local", "marketplace"] as const).map((key) => ({
    key,
    label:
      key === "all"
        ? "All"
        : key === "github"
          ? "GitHub"
          : key === "local"
            ? "This machine"
            : "Marketplace",
    onPick: () => setLibSource(key),
  }));

  const pluginCards = plugins.map((plugin) => ({
    id: plugin.id,
    name: plugin.name,
    desc: plugin.desc,
    version: "v" + plugin.version,
    sourceLabel: sourceMeta[plugin.source].label,
    isGithub: plugin.source === "github",
    installed: plugin.installed,
    notInstalled: !plugin.installed,
    unbundled: !!plugin.unbundled,
    skillNames: plugin.skills,
    mcpNames: plugin.mcps,
    partText: plugin.skills.length + " skills · " + plugin.mcps.length + " MCP servers",
  }));

  return {
    source,
    sourceChips,
    skillFilters,
    skillCards,
    mcpCards,
    pluginCards,
  };
}
