import { expect, test } from "bun:test";
import { buildAddProjectMachineModel } from "./add-project-machine-model";
import type { Machine, State } from "./types";

const local = { id: "local", name: "This Mac", local: true, os: "macOS" } as Machine;
const remote = {
  id: "remote",
  name: "Mac Mini",
  local: false,
  os: "macOS",
  approvedRoots: ["/Users/me/Projects"],
} as Machine;

test("an existing folder is implicitly linked locally and only offers other machines", () => {
  const result = buildAddProjectMachineModel({
    state: {
      apSrc: "local",
      apSel: { local: true, remote: true },
      apPaths: {},
      apName: "agent-canvas",
    } as unknown as State,
    machines: [local, remote],
    colors: { blue: "blue" },
    machineStatus: () => ({ dot: "green" }),
    canSetupProjectOn: () => true,
    toggleMachine: () => undefined,
    setMachinePath: () => undefined,
  });

  expect(result.addMachines.map((machine) => machine.name)).toEqual(["Mac Mini"]);
  expect(result.addMachines[0]?.pathPlaceholder).toBe("/Users/me/Projects/agent-canvas");
  expect(result.selectedCount).toBe(1);
});
