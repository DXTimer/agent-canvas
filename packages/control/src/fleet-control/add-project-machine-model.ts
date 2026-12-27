import type { Machine, State } from "./types";

type AddProjectMachineModelOptions = {
  state: State;
  machines: Machine[];
  colors: Record<string, string>;
  machineStatus: (machineId: string) => { dot: string };
  canSetupProjectOn: (machine: Machine) => boolean;
  toggleMachine: (machineId: string) => void;
  setMachinePath: (machineId: string, path: string) => void;
};

export function buildAddProjectMachineModel({
  state,
  machines,
  colors: C,
  machineStatus,
  canSetupProjectOn,
  toggleMachine,
  setMachinePath,
}: AddProjectMachineModelOptions) {
  const addMachines = machines
    .filter((m) => canSetupProjectOn(m) && !(state.apSrc === "local" && m.local))
    .map((m) => {
      const selected = !!state.apSel[m.id];
      const ms = machineStatus(m.id);
      return {
        name: m.name,
        os: m.os,
        dot: ms.dot,
        selected,
        bg: selected ? "#13131a" : "#0e0e11",
        border: selected ? "#2c4a72" : "#1c1c20",
        boxBorder: selected ? C.blue : "#3a3a44",
        boxBg: selected ? C.blue : "transparent",
        check: selected ? "✓" : "",
        path: state.apPaths[m.id] || "",
        pathPlaceholder: m.approvedRoots[0]
          ? `${m.approvedRoots[0].replace(/\/$/, "")}/${state.apName || "project"}`
          : "machine default checkout path",
        toggle: () => {
          if (!state.apBusy) toggleMachine(m.id);
        },
        onPath: (e: { target: { value: string } }) => {
          if (!state.apBusy) setMachinePath(m.id, e.target.value);
        },
        onPathValue: (value: string) => {
          if (!state.apBusy) setMachinePath(m.id, value);
        },
      };
    });
  const selectedCount = addMachines.filter((machine) => machine.selected).length;
  return { addMachines, selectedCount };
}
