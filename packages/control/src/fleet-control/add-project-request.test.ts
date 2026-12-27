import { expect, test } from "bun:test";
import { createAddProjectRequest } from "./add-project-request";
import type { Machine, State } from "./types";

const machine = { id: "mac-mini" } as Machine;

test("an empty machine path lets the daemon choose its approved default", () => {
  const request = createAddProjectRequest(
    {
      apName: "Agent Canvas",
      apSrc: "git",
      apRepo: "https://example.com/agent-canvas.git",
      apSel: { [machine.id]: true },
      apPaths: {},
    } as unknown as State,
    [machine],
  );

  expect(request.deployments).toEqual([{ hostId: machine.id }]);
});
