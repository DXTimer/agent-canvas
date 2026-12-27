import { expect, test } from "bun:test";
import type {
  FilesystemContextRecord,
  HostRecord,
  ProjectDeploymentRecord,
  ProjectRecord,
  StartSessionRequest,
} from "@agent-canvas/shared";
import { assertPathApprovedForHost } from "../auth/trust";
import { createSessionContextResolver } from "./context-resolution";

test("remote session resolution matches deployments across equivalent repository spellings", async () => {
  const selectedProject: ProjectRecord = {
    id: "project-ssh",
    name: "sample-project",
    repoUrl: "git@github.com:ExampleOrg/sample-project.git",
    defaultBranch: "main",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const deploymentProject: ProjectRecord = {
    ...selectedProject,
    id: "project-scheme-less",
    repoUrl: "github.com/ExampleOrg/sample-project",
  };
  const deployment: ProjectDeploymentRecord = {
    id: "deployment-remote",
    projectId: deploymentProject.id,
    hostId: "host-remote",
    contextId: "context-remote",
    path: "/code/sample-project",
    branch: "main",
    commit: "abc123",
    dirty: false,
    worktrees: 0,
    syncedAt: "2026-08-21T00:00:00.000Z",
  };
  let createDeploymentCalls = 0;
  const resolver = createSessionContextResolver({
    localHostId: "host-local",
    refreshContexts: () => [],
    readProjects: () => ({ projects: [], deployments: [] }),
    persistProject: () => undefined,
    fleetProjects: async () => ({
      projects: [selectedProject, deploymentProject],
      deployments: [deployment],
    }),
    listContexts: () => [],
    createDeployment: async () => {
      createDeploymentCalls += 1;
      return deployment;
    },
    defaultDeploymentPath: () => "/code/sample-project",
    assertPathApprovedForHost: () => undefined,
    assertLocalWritable: () => undefined,
    assertLocalPathApproved: () => undefined,
    inferContext: () => {
      throw new Error("not used");
    },
    persistContext: () => undefined,
    fetchSignedJson: async () => {
      throw new Error("not used");
    },
  });

  const result = await resolver.resolveRemoteSessionRequest(
    { projectId: selectedProject.id, runtimeAdapter: "codex-cli", prompt: "Investigate" },
    { id: "host-remote" } as HostRecord,
  );

  expect(result.contextId).toBe(deployment.contextId);
  expect(result.projectId).toBe(deployment.projectId);
  expect(createDeploymentCalls).toBe(0);
});

test("remote authoring defers managed workspace validation to its owner without widening project roots", async () => {
  const target: HostRecord = {
    id: "remote",
    name: "Remote",
    address: "http://remote.test",
    daemonVersion: "1",
    capabilities: [],
    status: "online",
    lastSeen: "2026-09-28T00:00:00.000Z",
    pairing: {
      state: "paired",
      approvedRoots: ["/projects"],
      lastSeen: "2026-09-28T00:00:00.000Z",
      address: "http://remote.test",
    },
  };
  const context: FilesystemContextRecord = {
    id: "authoring-context",
    hostId: target.id,
    path: "/daemon/data/workflow-authoring/isolated-workspace",
    type: "controlled_workspace",
    label: "Workflow authoring",
    managedBy: "agent-canvas",
    createdAt: target.lastSeen,
    lastUsedAt: target.lastSeen,
  };
  const resolver = createSessionContextResolver({
    localHostId: "local",
    refreshContexts: () => [],
    readProjects: () => ({ projects: [], deployments: [] }),
    persistProject: () => {},
    fleetProjects: async () => ({ projects: [], deployments: [] }),
    listContexts: () => [],
    createDeployment: async () => {
      throw new Error("No deployment needed");
    },
    defaultDeploymentPath: () => "/projects",
    assertPathApprovedForHost: (host, path, action) =>
      assertPathApprovedForHost(host, path, action, "local"),
    assertLocalWritable: () => {},
    assertLocalPathApproved: () => {},
    inferContext: () => context,
    persistContext: () => {},
    fetchSignedJson: async <T>() => [context] as T,
  });
  const request: StartSessionRequest = {
    hostId: target.id,
    contextId: context.id,
    runtimeAdapter: "claude-code",
    prompt: "Author a workflow",
    reservedSessionId: "reserved-session",
    workflowAuthoring: { proposalId: "proposal", ownerHostId: "local" },
  };

  await resolver.assertRemoteSessionContextApproved(request, target);
  expect(target.pairing?.approvedRoots).toEqual(["/projects"]);
  // Merely marking a context as managed must not exempt an ordinary session.
  await expect(
    resolver.assertRemoteSessionContextApproved(
      { ...request, workflowAuthoring: undefined },
      target,
    ),
  ).rejects.toMatchObject({ status: 403 });
  context.path = "/projects/approved-repo";
  await resolver.assertRemoteSessionContextApproved(
    { ...request, workflowAuthoring: undefined },
    target,
  );
});
