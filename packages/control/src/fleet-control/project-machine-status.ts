import type { Machine } from "./types";

export function machineStatusById(machines: Machine[]) {
  const machinesById: Record<string, Machine> = {};
  machines.forEach((machine) => (machinesById[machine.id] = machine));
  return machinesById;
}

export function projectMachineStatus(
  machinesById: Record<string, Machine>,
  colors: Record<string, string>,
  id: string,
) {
  const machine = machinesById[id];
  const status = machine ? machine.status : "new";
  const map: Record<string, { dot: string; label: string; fg: string; bg: string }> = {
    live: { dot: colors.green, label: "LIVE", fg: "#7ee29a", bg: "rgba(63,185,80,.13)" },
    flaky: { dot: colors.amber, label: "FLAKY", fg: "#e8c06a", bg: "rgba(227,160,8,.13)" },
    offline: { dot: colors.red, label: "OFFLINE", fg: "#e88a85", bg: "rgba(248,81,73,.13)" },
    new: { dot: colors.gray, label: "NEW", fg: "#b6b6bf", bg: "rgba(139,139,149,.13)" },
  };
  return map[status];
}
