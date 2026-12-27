import assert from "node:assert/strict";
import test from "node:test";
import { context, deployment, host, project, session } from "./view-model-test-fixtures";
import {
  isProjectActiveSession,
  sessionsForDeployment,
  sessionsForProject,
  toProjectVM,
  toSessionVM,
} from "./view-models";

test("project deployments keep host identity and wt provisioning state", () => {
  const record = project();
  const recordDeployment = deployment({ projectId: record.id, wtProvisioned: true });

  const vm = toProjectVM(record, [recordDeployment], [host({ name: "local-display" })]);

  assert.equal(vm.deps[0].machineId, "host-1");
  assert.equal(vm.deps[0].contextId, "ctx-1");
  assert.equal(vm.deps[0].machine, "local-display");
  assert.equal(vm.deps[0].wtProvisioned, true);
});

test("project session rollups match deployment host/context ids", () => {
  const record = project();
  const recordDeployment = deployment({ projectId: record.id });
  const vm = toProjectVM(record, [recordDeployment], [host({ name: "display-host" })]);
  const matching = toSessionVM(
    session({
      title: "matching",
      contextId: "ctx-1",
      hostId: "host-1",
      updatedAt: new Date().toISOString(),
    }),
    host({ name: "display-host", lastSeen: new Date().toISOString() }),
    context({ label: "not-the-project-name" }),
    [],
    [],
  );
  const otherContext = toSessionVM(
    session({ id: "session-2", title: "other context", contextId: "ctx-2", hostId: "host-1" }),
    host({ name: "display-host" }),
    context({ id: "ctx-2", label: "agent-canvas" }),
    [],
    [],
  );
  const otherHost = toSessionVM(
    session({ id: "session-3", title: "other host", contextId: "ctx-1", hostId: "host-2" }),
    host({ id: "host-2", name: "agent-canvas" }),
    context(),
    [],
    [],
  );

  assert.deepEqual(
    sessionsForProject(vm, [matching, otherContext, otherHost]).map((item) => item.id),
    ["session-1"],
  );
  assert.deepEqual(
    sessionsForDeployment(vm.deps[0], [matching, otherContext, otherHost]).map((item) => item.id),
    ["session-1"],
  );
  assert.equal(isProjectActiveSession(matching), true);
});
