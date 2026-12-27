import { expect, test } from "bun:test";
import type { HostRecord, ProjectDeploymentRecord, ProjectRecord } from "@agent-canvas/shared";
import { stableId } from "../system/ids";
import { fleetProjectRecords } from "./fleet-records";
import { canonicalRepositoryIdentity } from "./repository-identity";

const sshRemote = "git@github.com:ExampleOrg/sample-project.git";
const httpsRemote = "https://github.com/ExampleOrg/sample-project.git";
const schemeLessRemote = "github.com/ExampleOrg/sample-project";
const canonicalProjectId = stableId(`project:${canonicalRepositoryIdentity(httpsRemote)}`);

function project(id: string, repoUrl: string, name = "sample-project"): ProjectRecord {
  return { id, name, repoUrl, defaultBranch: "main", createdAt: "2026-01-01T00:00:00.000Z" };
}

function deployment(
  projectId: string,
  hostId: string,
  contextId: string,
  syncedAt: string,
  commit: string,
): ProjectDeploymentRecord {
  return {
    id: stableId(`deployment:${projectId}:${hostId}:${contextId}`),
    projectId,
    hostId,
    contextId,
    path: `/code/${contextId}`,
    branch: "main",
    commit,
    dirty: false,
    worktrees: 0,
    syncedAt,
  };
}

test("fleet records merge mixed repository spellings and remap their deployments", async () => {
  const sshProjectId = stableId(`project:${sshRemote}`);
  const schemeLessProjectId = stableId(`project:${schemeLessRemote}`);
  const localDeployment = deployment(
    sshProjectId,
    "host-local",
    "context-local",
    "2026-08-20T00:00:00.000Z",
    "local",
  );
  const olderRemoteDeployment = deployment(
    canonicalProjectId,
    "host-remote",
    "context-remote",
    "2026-08-20T00:00:00.000Z",
    "older",
  );
  const newerRemoteDeployment = deployment(
    schemeLessProjectId,
    "host-remote",
    "context-remote",
    "2026-08-21T00:00:00.000Z",
    "newer",
  );
  const remoteHost = { id: "host-remote" } as HostRecord;

  const result = await fleetProjectRecords({
    localProjects: {
      projects: [project(sshProjectId, sshRemote, "SSH project")],
      deployments: [localDeployment],
    },
    remoteHosts: [remoteHost],
    fetchRemoteProjects: async () => ({
      projects: [
        project(canonicalProjectId, httpsRemote, "Canonical project"),
        project(schemeLessProjectId, schemeLessRemote, "Legacy project"),
      ],
      deployments: [olderRemoteDeployment, newerRemoteDeployment],
    }),
    markHostFetchFailed: () => undefined,
  });

  expect(result.projects).toEqual([
    expect.objectContaining({
      id: canonicalProjectId,
      name: "Canonical project",
      repoUrl: httpsRemote,
    }),
  ]);
  expect(result.deployments).toHaveLength(2);
  expect(result.deployments).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: stableId(`deployment:${canonicalProjectId}:host-local:context-local`),
        projectId: canonicalProjectId,
        contextId: "context-local",
      }),
      expect.objectContaining({
        id: stableId(`deployment:${canonicalProjectId}:host-remote:context-remote`),
        projectId: canonicalProjectId,
        contextId: "context-remote",
        commit: "newer",
      }),
    ]),
  );
});

test("fleet records replace a scheme-less clone URL with its usable canonical URL", async () => {
  const legacyId = stableId(`project:${schemeLessRemote}`);
  const result = await fleetProjectRecords({
    localProjects: { projects: [], deployments: [] },
    remoteHosts: [{ id: "host-remote" } as HostRecord],
    fetchRemoteProjects: async () => ({
      projects: [project(legacyId, schemeLessRemote)],
      deployments: [],
    }),
    markHostFetchFailed: () => undefined,
  });

  expect(result.projects[0]).toMatchObject({ id: canonicalProjectId, repoUrl: httpsRemote });
});

test("fleet records deterministically retain an available transport URL", async () => {
  const sshProjectId = stableId(`project:${sshRemote}`);
  const schemeLessProjectId = stableId(`project:${schemeLessRemote}`);
  const remoteHost = { id: "host-remote" } as HostRecord;
  const aggregate = (projects: ProjectRecord[]) =>
    fleetProjectRecords({
      localProjects: { projects: [], deployments: [] },
      remoteHosts: [remoteHost],
      fetchRemoteProjects: async () => ({ projects, deployments: [] }),
      markHostFetchFailed: () => undefined,
    });
  const candidates = [
    project(schemeLessProjectId, schemeLessRemote),
    project(sshProjectId, sshRemote),
  ];

  const forward = await aggregate(candidates);
  const reversed = await aggregate([...candidates].reverse());

  expect(forward.projects[0].repoUrl).toBe(sshRemote);
  expect(reversed.projects[0].repoUrl).toBe(sshRemote);
  expect(reversed.projects).toEqual(forward.projects);
});

test("a remote raw ID collision cannot remap the local project's deployment", async () => {
  const sharedRawId = "shared-raw-project-id";
  const localRemote = "https://github.com/ExampleOrg/local-project.git";
  const otherRemote = "https://github.com/ExampleOrg/other-project.git";
  const localCanonicalId = stableId(`project:${canonicalRepositoryIdentity(localRemote)}`);
  const otherCanonicalId = stableId(`project:${canonicalRepositoryIdentity(otherRemote)}`);
  const localDeployment = deployment(
    sharedRawId,
    "host-local",
    "context-local",
    "2026-08-21T00:00:00.000Z",
    "local",
  );
  const remoteDeployment = deployment(
    sharedRawId,
    "host-remote",
    "context-remote",
    "2026-08-21T00:00:00.000Z",
    "remote",
  );

  const result = await fleetProjectRecords({
    localProjects: {
      projects: [project(sharedRawId, localRemote, "Local project")],
      deployments: [localDeployment],
    },
    remoteHosts: [{ id: "host-remote" } as HostRecord],
    fetchRemoteProjects: async () => ({
      projects: [project(sharedRawId, otherRemote, "Other project")],
      deployments: [remoteDeployment],
    }),
    markHostFetchFailed: () => undefined,
  });

  expect(result.projects.map((candidate) => candidate.id).sort()).toEqual(
    [localCanonicalId, otherCanonicalId].sort(),
  );
  expect(result.deployments).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: stableId(`deployment:${localCanonicalId}:host-local:context-local`),
        projectId: localCanonicalId,
        hostId: "host-local",
      }),
      expect.objectContaining({
        id: stableId(`deployment:${otherCanonicalId}:host-remote:context-remote`),
        projectId: otherCanonicalId,
        hostId: "host-remote",
      }),
    ]),
  );
});

test("remote records omit spoofed-host, orphaned, and ambiguous project deployments", async () => {
  const trustedRemote = "https://github.com/ExampleOrg/trusted-project.git";
  const trustedProjectId = stableId(`project:${canonicalRepositoryIdentity(trustedRemote)}`);
  const ambiguousRawId = "ambiguous-project-id";
  const valid = deployment(
    trustedProjectId,
    "host-remote",
    "context-valid",
    "2026-08-21T00:00:00.000Z",
    "valid",
  );

  const result = await fleetProjectRecords({
    localProjects: { projects: [], deployments: [] },
    remoteHosts: [{ id: "host-remote" } as HostRecord],
    fetchRemoteProjects: async () => ({
      projects: [
        project(trustedProjectId, trustedRemote, "Trusted project"),
        project(ambiguousRawId, "https://github.com/ExampleOrg/ambiguous-one.git", "Ambiguous one"),
        project(ambiguousRawId, "https://github.com/ExampleOrg/ambiguous-two.git", "Ambiguous two"),
      ],
      deployments: [
        valid,
        deployment(
          trustedProjectId,
          "host-local",
          "context-spoofed-local",
          "2026-08-21T00:00:00.000Z",
          "spoofed-local",
        ),
        deployment(
          trustedProjectId,
          "host-other",
          "context-spoofed-other",
          "2026-08-21T00:00:00.000Z",
          "spoofed-other",
        ),
        deployment(
          "missing-project-id",
          "host-remote",
          "context-orphaned",
          "2026-08-21T00:00:00.000Z",
          "orphaned",
        ),
        deployment(
          ambiguousRawId,
          "host-remote",
          "context-ambiguous",
          "2026-08-21T00:00:00.000Z",
          "ambiguous",
        ),
      ],
    }),
    markHostFetchFailed: () => undefined,
  });

  expect(result.deployments).toEqual([valid]);
});

test("fleet project records report the hosts that could not be reached", async () => {
  const failed: string[] = [];
  const reachable = { id: "host-reachable", address: "http://reachable" } as HostRecord;
  const asleep = { id: "host-asleep", address: "http://asleep" } as HostRecord;
  const remoteProject = project(canonicalProjectId, httpsRemote);
  const remoteDeployment = deployment(
    canonicalProjectId,
    "host-reachable",
    "context-remote",
    "2026-08-21T00:00:00.000Z",
    "remote",
  );

  const result = await fleetProjectRecords({
    localProjects: { projects: [], deployments: [] },
    remoteHosts: [asleep, reachable],
    fetchRemoteProjects: async (host) => {
      if (host.id === "host-asleep") throw new Error("asleep");
      return { projects: [remoteProject], deployments: [remoteDeployment] };
    },
    markHostFetchFailed: (host) => failed.push(host.id),
  });

  // The reachable host's records survive; the unreachable one is named.
  expect(result.projects.map((item) => item.id)).toEqual([canonicalProjectId]);
  expect(result.deployments).toEqual([remoteDeployment]);
  expect(failed).toEqual(["host-asleep"]);
  expect(result.partial).toBe(true);
  expect(result.failures).toEqual([
    { hostId: "host-asleep", address: "http://asleep", message: "asleep" },
  ]);
});

test("fleet project records mark a fully reachable fleet as complete", async () => {
  const result = await fleetProjectRecords({
    localProjects: { projects: [], deployments: [] },
    remoteHosts: [{ id: "host-remote", address: "http://remote" } as HostRecord],
    fetchRemoteProjects: async () => ({ projects: [], deployments: [] }),
    markHostFetchFailed: () => undefined,
  });

  expect(result.partial).toBe(false);
  expect(result.failures).toEqual([]);
});
