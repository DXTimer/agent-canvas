import type { ProviderInstanceRecord } from "@agent-canvas/shared";
import type { Machine, Project, State } from "./types";
import {
  pickerProviderInstances,
  providerInstanceOptionLabel,
  uiToolForKind,
} from "./provider-instance-picker";
import { projectsAvailableOnMachine } from "./session-compose-helpers";

type ColorMap = Record<string, string>;

type ToolAvailability = {
  runnable: boolean;
  meta: string;
};

type ComposerMenuModelOptions = {
  state: State;
  projects: Project[];
  machines: Machine[];
  colors: ColorMap;
  toolColor: ColorMap;
  toolAvailability: (tool: string) => ToolAvailability;
  setComposeValue: (key: "cProject" | "cHost" | "cTool", value: string) => void;
  // The enabled provider instances (profile catalog) the picker lists, and the
  // callback that stamps the picked instance (id + kind) onto the composer.
  providerInstances: ProviderInstanceRecord[];
  selectedProviderInstanceId: string;
  selectProviderInstance: (instance: ProviderInstanceRecord) => void;
  // Open the add-instance wizard / the profiles management panel — the two
  // catalog-editing entries appended to the profile picker (Slice 6).
  openAddProfile: () => void;
  openManageProfiles: () => void;
  windowHeight: number;
};

export function buildComposerMenuModel({
  state,
  projects,
  machines,
  colors: C,
  toolColor,
  toolAvailability,
  setComposeValue,
  providerInstances,
  selectedProviderInstanceId,
  selectProviderInstance,
  openAddProfile,
  openManageProfiles,
  windowHeight,
}: ComposerMenuModelOptions) {
  const cq = (state.comboQ || "").toLowerCase();
  const setVal = (key: "cProject" | "cHost" | "cTool", val: string) => () =>
    setComposeValue(key, val);
  const availableProjects = projectsAvailableOnMachine(projects, machines, state.cHost);
  const projItems = availableProjects
    .filter((project) => !cq || project.name.toLowerCase().includes(cq))
    .map((project) => ({
      label: project.name,
      icon: "⌥",
      dotColor: "#55555e",
      meta: "",
      fg: project.id === state.cProject || project.name === state.cProject ? "#ECECEF" : "#9b9ba6",
      check: project.id === state.cProject || project.name === state.cProject ? "✓" : "",
      pick: setVal("cProject", project.name),
    }));
  const hostList = machines
    .filter((machine) => machine.canStart !== false)
    .map((machine) => ({
      value: machine.id,
      label:
        machines.filter((other) => other.name === machine.name).length > 1
          ? `${machine.name} · ${machine.id}`
          : machine.name,
      dot:
        machine.status === "offline"
          ? C.red
          : machine.status === "flaky"
            ? C.amber
            : machine.status === "new"
              ? C.gray
              : C.green,
      meta: machine.status,
    })) as { value: string; label: string; dot: string; meta: string }[];
  const hostItems = hostList
    .filter((h) => !cq || (h.label || h.value).toLowerCase().includes(cq))
    .map((h) => ({
      label: h.label || h.value,
      icon: "◉",
      dotColor: h.dot,
      meta: h.meta,
      fg: h.value === state.cHost ? "#ECECEF" : "#9b9ba6",
      check: h.value === state.cHost ? "✓" : "",
      pick: setVal("cHost", h.value),
    }));
  // Profile picker: one row per enabled provider INSTANCE (profile / harness /
  // transport), built from the real persisted registry. Availability is keyed by
  // the instance's UI tool (kind), reusing the existing per-host wiring checks.
  const profileList = pickerProviderInstances(providerInstances).map((instance) => {
    const uiTool = uiToolForKind(instance.kind);
    return {
      instance,
      uiTool,
      // Primary display = the instance's CUSTOM label, so two profiles of the
      // same kind+transport (e.g. a user-made "Turbo" vs the default
      // "Codex (app-server)") are distinguishable and searchable. The derived
      // "Brand · transport" moves to the subtitle. Mirrors the management panel,
      // which already keys its cards off the label.
      label: instance.label,
      subtitle: providerInstanceOptionLabel(instance),
      dot: toolColor[uiTool] || "#9b9ba6",
      ...toolAvailability(uiTool),
    };
  });
  const toolItems = profileList
    .filter(
      (p) =>
        !cq ||
        p.label.toLowerCase().includes(cq) ||
        p.subtitle.toLowerCase().includes(cq) ||
        p.instance.kind.toLowerCase().includes(cq) ||
        p.instance.transport.toLowerCase().includes(cq),
    )
    .map((p) => {
      const selected = p.instance.id === selectedProviderInstanceId;
      return {
        label: p.label,
        icon: "■",
        // The row's brand mark. The view renders it in place of the `icon`
        // glyph, so a profile whose custom label says nothing about its harness
        // ("Turbo") is still identifiable at a glance.
        iconKind: p.instance.kind as string | undefined,
        dotColor: p.dot,
        // Runnable rows surface the brand · transport subtitle (so label + kind
        // + transport are all visible); blocked rows surface the reason instead.
        meta: p.runnable ? p.subtitle : p.meta || "not wired",
        fg: p.runnable ? (selected ? "#ECECEF" : "#9b9ba6") : "#4a4a53",
        check: selected ? "✓" : "",
        disabled: !p.runnable,
        pick: p.runnable ? () => selectProviderInstance(p.instance) : () => undefined,
      };
    });
  // Catalog-editing entries, always at the foot of the profile picker (Slice 6):
  // build a new profile, or open the management panel. Not filtered by the search
  // query so they stay reachable.
  const profileActionItems: (typeof toolItems)[number][] = [
    {
      // The glyph belongs to the icon column the other rows use; carrying it in
      // the label too rendered the row as "＋ ＋ Add profile".
      label: "Add profile",
      icon: "＋",
      iconKind: undefined,
      dotColor: "#3fb950",
      meta: "new",
      fg: "#9b9ba6",
      check: "",
      disabled: false,
      pick: openAddProfile,
    },
    {
      label: "Manage profiles",
      icon: "⚙",
      iconKind: undefined,
      dotColor: "#9b9ba6",
      meta: "",
      fg: "#9b9ba6",
      check: "",
      disabled: false,
      pick: openManageProfiles,
    },
  ];
  const toolMenuItems = toolItems.concat(profileActionItems);
  let cmItems: (typeof projItems | typeof hostItems | typeof toolItems)[number][] = [];
  let cmSearch = false;
  let cmPlaceholder = "";
  let cmEmptyText = "no matches";
  if (state.menu === "project") {
    cmItems = projItems;
    cmSearch = true;
    cmPlaceholder = state.cHost ? "Search projects on this machine…" : "Select a machine first";
    cmEmptyText = cq ? "no matches" : "no projects on this machine";
  } else if (state.menu === "host") {
    cmItems = hostItems;
    cmSearch = false;
    cmPlaceholder = "";
  } else if (state.menu === "tool") {
    cmItems = toolMenuItems;
    cmSearch = true;
    cmPlaceholder = "Search profiles…";
  }
  const mr = state.menuRect;
  // The menu is at least as wide as its trigger, but the profile picker needs
  // its own floor: its trigger shrank to a brand mark plus a transport, while
  // its rows still carry full profile names ("Claude Code (Agent SDK)") that
  // are useless truncated to the trigger's width.
  const cmMinWidth = state.menu === "tool" ? 280 : 190;
  const cmMaxWidth = state.menu === "tool" ? 320 : 280;
  const cmWidth = Math.min(Math.max(Math.round(mr?.width ?? 0), cmMinWidth), cmMaxWidth);
  const cmStyle = mr
    ? `position:fixed; left:${Math.round(mr.left)}px; bottom:${Math.round(windowHeight - mr.top + 8)}px; width:${cmWidth}px; max-width:${cmMaxWidth}px; background:#161619; border:1px solid #2c2c34; border-radius:10px; padding:5px; box-shadow:0 18px 50px rgba(0,0,0,.6); z-index:91;`
    : "display:none;";
  // Open above the trigger like a composer menu, unless the composer sits near
  // the top of the page (a new session) and the list would be crushed to a few
  // rows; then open below where there is room.
  const spaceAbove = mr?.top ?? 0;
  const spaceBelow = windowHeight - (mr?.bottom ?? mr?.top ?? 0);
  const openBelow = Boolean(mr) && spaceAbove < 360 && spaceBelow > spaceAbove;
  const cmPosition = mr
    ? openBelow
      ? {
          start: Math.round(mr.left),
          top: Math.round((mr.bottom ?? mr.top) + 8),
          width: cmWidth,
        }
      : {
          start: Math.round(mr.left),
          bottom: Math.round(windowHeight - mr.top + 8),
          width: cmWidth,
        }
    : null;

  return {
    hostList,
    cmItems,
    cmSearch,
    cmPlaceholder,
    cmEmptyText,
    cmStyle,
    cmPosition,
  };
}
