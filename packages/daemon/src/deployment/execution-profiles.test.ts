import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type {
  DeploymentExecutionProfile,
  HostRecord,
  ProjectDeploymentRecord,
  StartSessionRequest,
} from "@agent-canvas/shared";
import { DeploymentStore } from "./store";
import { DeploymentExecutionProfiles } from "./execution-profiles";

function fixture() {
  const store = new DeploymentStore(new Database(":memory:"), "controller");
  const admin = store.initialize("Pilot", "Owner", "http://127.0.0.1:44390").member!;
  store.claim("host", "mini", admin.id);
  const member = { id: "member", name: "Windows colleague", administrator: false };
  store.putMember(member);
  store.share("host", "mini", admin.id, [{ memberId: member.id, access: "use" }]);
  const profiles = new DeploymentExecutionProfiles(store);
  const profile: DeploymentExecutionProfile = {
    id: "mini-codex",
    label: "Codex on Mini",
    hostId: "mini",
    providerInstanceId: "codex-app-server",
    projectIds: ["prepared-project"],
    runtimeAdapter: "codex-cli",
    authentication: "host-login",
    runtimeMode: "auto-accept-edits",
    enabled: true,
  };
  profiles.save(admin.id, profile);
  const hosts = [
    { id: "mini", capabilities: [{ id: "deployment.browser-execution.v1", available: true }] },
  ] as HostRecord[];
  const deployments = [
    {
      id: "deployment",
      hostId: "mini",
      projectId: "prepared-project",
      contextId: "base-context",
      path: "/pilot/repository",
    },
  ] as ProjectDeploymentRecord[];
  const request = (): StartSessionRequest => ({
    deploymentExecutionProfileId: profile.id,
    projectId: "prepared-project",
    runtimeAdapter: "codex-cli",
    prompt: "Run a task",
  });
  return { store, admin, member, profiles, profile, hosts, deployments, request };
}
test("host-login launch resolves the prepared context, forces a new worktree and retains its policy snapshot", () => {
  const f = fixture(),
    request = f.request();
  const binding = f.profiles.prepare(f.member.id, request, f.hosts, f.deployments);
  expect(request.contextId).toBe("base-context");
  expect(request.hostId).toBe("mini");
  expect(request.worktree).toEqual({ create: true });
  expect(request.launchOptions).toEqual({ runtimeMode: "auto-accept-edits" });
  f.store.createJob("job", "mini", f.member.id);
  f.profiles.bind("job", binding);
  f.store.bindJob("job", "mini", "session");
  f.profiles.save(f.admin.id, { ...f.profile, providerInstanceId: "replacement-profile" });
  expect(f.profiles.session("session")?.profile.providerInstanceId).toBe("codex-app-server");
  expect(f.store.resource("session", "session")?.ownerMemberId).toBe(f.member.id);
  expect(f.store.accountForSession("session")).toBeUndefined();
});
test("browser callers cannot select private compute, paths, other providers or elevated execution", () => {
  const f = fixture();
  const invalid = [
    { projectId: "private-project" },
    { contextId: "private-context" },
    { hostId: "controller" },
    { providerInstanceId: "codex-cli" },
    { launchOptions: { runtimeMode: "full-access" } },
    { worktree: { create: false } },
    { launchOptions: { bypassPermissions: true } },
    { chatGptConnectionId: "someone-elses-account" },
    { path: "/private" },
  ];
  for (const patch of invalid)
    expect(() =>
      f.profiles.prepare(
        f.member.id,
        { ...f.request(), ...patch } as StartSessionRequest,
        f.hosts,
        f.deployments,
      ),
    ).toThrow();
  f.store.share("host", "mini", f.admin.id, []);
  expect(() => f.profiles.prepare(f.member.id, f.request(), f.hosts, f.deployments)).toThrow(
    "not been shared",
  );
});
test("another session's worktree cannot become a prepared launch root even when its repository is permitted", () => {
  const f = fixture();
  f.deployments.push({
    ...f.deployments[0]!,
    id: "private-worktree",
    contextId: "private-worktree-context",
    ownerSessionId: "another-member-session",
  });
  expect(() =>
    f.profiles.prepare(
      f.member.id,
      { ...f.request(), contextId: "private-worktree-context" },
      f.hosts,
      f.deployments,
    ),
  ).toThrow("unavailable");
});
test("unupdated workers and disabled profiles reject launches and member-supplied profile writes fail", () => {
  const f = fixture();
  expect(() =>
    f.profiles.prepare(
      f.member.id,
      f.request(),
      [{ ...f.hosts[0]!, capabilities: [] }],
      f.deployments,
    ),
  ).toThrow("Update");
  expect(() => f.profiles.save(f.member.id, f.profile)).toThrow("administrators");
  f.profiles.save(f.admin.id, { ...f.profile, enabled: false });
  expect(() => f.profiles.prepare(f.member.id, f.request(), f.hosts, f.deployments)).toThrow(
    "disabled",
  );
});
