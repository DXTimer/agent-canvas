import { expect, test } from "bun:test";
import { stableId } from "../system/ids";
import { projectFromAddRequest } from "./records";
import { canonicalRepositoryIdentity } from "./repository-identity";

const sshRemote = "git@github.com:ExampleOrg/sample-project.git";
const httpsRemote = "https://github.com/ExampleOrg/sample-project.git";
const canonicalRemote = "https://github.com/ExampleOrg/sample-project.git";

test("canonicalRepositoryIdentity makes common SSH and HTTPS remote forms equivalent", () => {
  expect(canonicalRepositoryIdentity(sshRemote)).toBe(canonicalRemote);
  expect(canonicalRepositoryIdentity(httpsRemote)).toBe(canonicalRemote);
  expect(canonicalRepositoryIdentity("https://github.com/ExampleOrg/sample-project")).toBe(
    canonicalRemote,
  );
  expect(canonicalRepositoryIdentity("github.com/ExampleOrg/sample-project")).toBe(canonicalRemote);
  expect(canonicalRepositoryIdentity("ssh://git@GitHub.com/ExampleOrg/sample-project.git/")).toBe(
    canonicalRemote,
  );
});

test("projectFromAddRequest keys Git projects by canonical identity and preserves clone URLs", () => {
  const sshProject = projectFromAddRequest(
    { name: "", source: { kind: "git", repoUrl: sshRemote }, deployments: [] },
    "2026-08-21T00:00:00.000Z",
    "main",
  );
  const httpsProject = projectFromAddRequest(
    { name: "", source: { kind: "git", repoUrl: httpsRemote }, deployments: [] },
    "2026-08-21T00:00:00.000Z",
    "main",
  );
  const schemeLessRemote = "github.com/ExampleOrg/sample-project";
  const schemeLessProject = projectFromAddRequest(
    { name: "", source: { kind: "git", repoUrl: schemeLessRemote }, deployments: [] },
    "2026-08-21T00:00:00.000Z",
    "main",
  );

  expect(sshProject.id).toBe(stableId(`project:${canonicalRemote}`));
  expect(httpsProject.id).toBe(sshProject.id);
  expect(schemeLessProject.id).toBe(sshProject.id);
  expect(sshProject.name).toBe("sample-project");
  expect(sshProject.repoUrl).toBe(sshRemote);
  expect(httpsProject.repoUrl).toBe(httpsRemote);
  expect(schemeLessProject.repoUrl).toBe(schemeLessRemote);
});

test("canonicalRepositoryIdentity preserves local file and Windows path remotes", () => {
  const localRemotes = [
    "file:///Users/me/code/sample-project.git",
    "file://server/share/sample-project.git",
    "C:\\Users\\me\\code\\sample-project.git",
    "C:/Users/me/code/sample-project.git",
    "./sample-project.git",
    "../sample-project.git",
  ];

  for (const remote of localRemotes) {
    expect(canonicalRepositoryIdentity(remote)).toBe(remote);
  }
});

test("projectFromAddRequest keeps local-path project identity unchanged", () => {
  const path = "/Users/me/code/sample-project";
  const project = projectFromAddRequest(
    { name: "", source: { kind: "local", path }, deployments: [] },
    "2026-08-21T00:00:00.000Z",
    "main",
  );

  expect(project.id).toBe(stableId(`project:${path}`));
  expect(project.repoUrl).toBeUndefined();
});
