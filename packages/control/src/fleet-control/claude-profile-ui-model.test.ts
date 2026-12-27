import { expect, test } from "bun:test";
import {
  uniqueProviderInstances,
  claudeProfileKey,
  type ClaudeProfileSnapshot,
  type HostRecord,
  type ProviderInstanceRecord,
} from "@agent-canvas/shared";
import {
  accountPresentation,
  ageProfileObservation,
  claudeLoginGuidance,
  profileFailureMessage,
  profileHostAccess,
  withClaudeProfileFields,
  sharedClaudeProfileLabels,
} from "./claude-profile-ui-model";
import { buildCreateRequest, emptyWizardDraft } from "./provider-instance-wizard-model";

const snapshot: ClaudeProfileSnapshot = {
  protocolVersion: 1,
  profile: { hostId: "remote", instanceId: "work" },
  configRevision: "1",
  cwd: "/work/a's repo",
  identity: {
    profile: { hostId: "remote", instanceId: "work" },
    configRevision: "1",
    transport: "claude-sdk",
    configDirectory: "/accounts/personal",
    configDirectoryOverride: true,
    credentialScopeKey: "native",
    continuationKey: "history",
    authMode: "subscription",
    executable: "/bin/claude test",
  },
  account: {
    state: "current",
    checkedAt: "2026-10-14T00:00:00Z",
    validUntil: "2026-10-14T00:01:00Z",
    value: {
      source: "claude-sdk-initialization",
      loginState: "authenticated",
      authMode: "subscription",
      email: "verified@example.com",
      subscriptionType: "max",
    },
  },
  quota: { state: "unknown" },
};

test("account freshness expires locally and configured API credentials never become a subscription", () => {
  expect(accountPresentation(snapshot, Date.parse("2026-10-14T00:00:59Z")).verified).toBe(true);
  const stale = accountPresentation(snapshot, Date.parse("2026-10-14T00:01:00Z"));
  expect(stale.verified).toBe(false);
  expect(stale.label).toContain("stale");
  const api = structuredClone(snapshot);
  if (api.account.state !== "current") throw Error();
  api.account.value = {
    source: "claude-sdk-initialization",
    loginState: "unknown",
    authMode: "api",
  };
  expect(accountPresentation(api, 0).mode).toBe("API credentials");
  expect(accountPresentation(api, 0).verified).toBe(false);
  expect(claudeLoginGuidance(api)).toBeUndefined();
  expect(ageProfileObservation({ state: "unknown" }, 0)).toEqual({ state: "unknown" });
});

test("login guidance quotes only the host-resolved nonsecret identity and preserves unset namespace", () => {
  const command = claudeLoginGuidance(snapshot)!;
  expect(command).toBe(
    "cd '/work/a'\\''s repo' && env 'CLAUDE_CONFIG_DIR=/accounts/personal' '/bin/claude test' auth login",
  );
  expect(claudeLoginGuidance(snapshot, "powershell")).toBe(
    "Set-Location -LiteralPath '/work/a''s repo' -ErrorAction Stop; & env 'CLAUDE_CONFIG_DIR=/accounts/personal' '/bin/claude test' auth login",
  );
  const native = structuredClone(snapshot);
  native.identity = { ...native.identity, configDirectoryOverride: false };
  expect(claudeLoginGuidance(native)).toContain("env -u CLAUDE_CONFIG_DIR");
  native.identity = { ...native.identity, authMode: "configured" };
  expect(claudeLoginGuidance(native)).toBeDefined();
  native.account = { state: "unknown" };
  expect(claudeLoginGuidance(native)).toBeUndefined();
});

test("typed fields own aliases and new Claude profiles carry subscription intent and owning host", () => {
  expect(
    withClaudeProfileFields(
      { homePath: "old", command: "hidden", binPath: "legacy", model: "sonnet" },
      { homePath: "", command: "", authMode: "configured" },
    ),
  ).toEqual({ model: "sonnet", authMode: "configured" });
  const request = buildCreateRequest(
    {
      ...emptyWizardDraft(),
      label: "Personal",
      hostId: "remote",
      homePath: " ~/.claude-personal ",
      command: "/usr/local/bin/claude",
    },
    new Set(),
  );
  expect(request?.hostId).toBe("remote");
  expect(request?.config).toEqual({
    homePath: "~/.claude-personal",
    command: "/usr/local/bin/claude",
    authMode: "subscription",
  });
});

test("host version, ownership, offline and read-only pairing gate effects without hiding cached data", () => {
  const host = {
    status: "online",
    capabilities: [{ id: "provider.profiles.v1", available: true, values: ["1"] }],
  } as HostRecord;
  expect(profileHostAccess(host).writable).toBe(true);
  expect(
    profileHostAccess({ ...host, pairing: { readOnly: true } as HostRecord["pairing"] }).writable,
  ).toBe(false);
  expect(profileHostAccess({ ...host, access: "use" }).writable).toBe(false);
  expect(profileHostAccess({ ...host, status: "offline" }).supported).toBe(true);
  expect(profileHostAccess({ ...host, status: "offline" }).writable).toBe(false);
  expect(profileHostAccess({ ...host, capabilities: [] }).supported).toBe(false);
  expect(
    profileFailureMessage({
      code: "configuration_conflict",
      operation: "check",
      message: "private native output",
    }),
  ).not.toContain("private");
});

test("fleet profile identity retains matching slugs on different hosts", () => {
  expect(
    uniqueProviderInstances([
      { id: "work", hostId: "local" },
      { id: "work", hostId: "remote" },
      { id: "work", hostId: "local" },
    ]),
  ).toHaveLength(2);
});

test("shared login warnings use an observed owning-host namespace, never email or a matching slug", () => {
  const instances = [
    { id: "work", hostId: "remote", kind: "claude-code", label: "Work" },
    { id: "sdk", hostId: "remote", kind: "claude-code", label: "SDK alias" },
    { id: "personal", hostId: "remote", kind: "claude-code", label: "Personal" },
    { id: "work", hostId: "local", kind: "claude-code", label: "Local" },
  ] as ProviderInstanceRecord[];
  const snapshots: Record<string, ClaudeProfileSnapshot> = {};
  for (const instance of instances) {
    const profile = { hostId: instance.hostId, instanceId: instance.id };
    snapshots[claudeProfileKey(profile)] = {
      ...snapshot,
      profile,
      identity: {
        ...snapshot.identity,
        profile,
        // Equal opaque keys on different hosts still cannot imply a shared login.
        credentialScopeKey: instance.id === "personal" ? "isolated" : "native",
      },
    };
  }
  expect(sharedClaudeProfileLabels(instances[0]!, instances, snapshots)).toEqual(["SDK alias"]);
  expect(sharedClaudeProfileLabels(instances[2]!, instances, snapshots)).toEqual([]);
  expect(sharedClaudeProfileLabels(instances[0]!, instances, {})).toEqual([]);
});
