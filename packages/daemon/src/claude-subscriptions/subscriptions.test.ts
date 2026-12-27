import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ClaudeSubscriptionAccount } from "../../../shared/src/claude-subscriptions";
import {
  NativeClaudeCredentialStore,
  type ClaudeAccountSecret,
  type ClaudeOAuth,
  type ClaudeCredentialStore,
} from "./native-store";
import { writeObject } from "./files";
import { chooseSubscription, nextSubscriptionReset } from "./policy";
import {
  ClaudeAccountError,
  createClaudeSubscriptionProvider,
  normalizeUsage,
  type ClaudeSubscriptionProvider,
} from "./provider";
import { ClaudeSubscriptionsService } from "./service";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((p) => rm(p, { recursive: true, force: true })));
});
async function directory() {
  const d = await mkdtemp(join(tmpdir(), "claude-subscriptions-test-"));
  directories.push(d);
  return d;
}
const at = Date.now();
const oauth = (name: string): ClaudeOAuth => ({
  accessToken: `test-${name}`,
  refreshToken: `refresh-${name}`,
  expiresAt: at + 3600_000,
  scopes: ["user:profile", "user:inference"],
  subscriptionType: "max",
});
const windows = (five: number, week: number) =>
  normalizeUsage({
    five_hour: { utilization: five, resets_at: new Date(at + 3600_000).toISOString() },
    seven_day: { utilization: week, resets_at: new Date(at + 86400_000).toISOString() },
  });
const account = (
  id: string,
  active: boolean,
  five: number,
  week: number,
): ClaudeSubscriptionAccount => ({
  id,
  email: id,
  organizationId: id,
  label: id,
  subscriptionType: "max",
  enabled: true,
  active,
  status: five >= 100 || week >= 100 ? "limited" : "ready",
  windows: windows(five, week),
  checkedAt: new Date(at).toISOString(),
});

test("exhausted weekly and five-hour accounts stay put; earliest usable account waits for all its windows", () => {
  const a = account("a", true, 30, 100),
    b = account("b", false, 100, 40);
  expect(chooseSubscription([a, b], at, 100)).toBeUndefined();
  expect(nextSubscriptionReset([a, b], at)).toBe(new Date(at + 3600_000).toISOString());
  b.windows = windows(100, 100);
  expect(nextSubscriptionReset([a, b], at)).toBe(new Date(at + 86400_000).toISOString());
});
test("rotation needs fresh known quota; disabled, unknown, stale and post-reset estimates are not candidates", () => {
  const a = account("a", true, 100, 40),
    b = account("b", false, 5, 10);
  expect(chooseSubscription([a, b], at, 100)).toBe("b");
  for (const bad of [
    { ...b, enabled: false },
    { ...b, status: "unknown" as const },
    { ...b, checkedAt: new Date(at - 121000).toISOString() },
  ])
    expect(chooseSubscription([a, bad], at, 100)).toBeUndefined();
  expect(chooseSubscription([{ ...a, status: "unknown" }, b], at, 100)).toBeUndefined();
  b.windows[0]!.resetsAt = new Date(at - 1).toISOString();
  expect(chooseSubscription([a, b], at, 100)).toBeUndefined();
});
test("missing provider windows, malformed values and NaN do not imply free capacity", () => {
  for (const data of [
    {},
    { five_hour: { utilization: 0 } },
    { five_hour: { utilization: NaN }, seven_day: { utilization: 0 } },
  ])
    expect(() => normalizeUsage(data)).toThrow();
  expect(
    normalizeUsage({
      five_hour: { utilization: 0 },
      seven_day: { utilization: 0 },
      seven_day_sonnet: null,
      extra_usage: { utilization: 100 },
    }),
  ).toHaveLength(2);
});
test("provider adapter uses subscription endpoints and does not disclose response bodies or tokens in errors", async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const provider = createClaudeSubscriptionProvider((async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ error: "private-test-access-token" }), {
      status: 429,
      headers: { "retry-after": "600" },
    });
  }) as typeof fetch);
  try {
    await provider.usage(oauth("a"));
    throw new Error("expected failure");
  } catch (e) {
    expect(e).toBeInstanceOf(ClaudeAccountError);
    expect(String(e)).not.toContain("private-test");
    expect((e as ClaudeAccountError).retryAt).toBeGreaterThan(at + 500000);
  }
  expect(calls[0]!.url).toBe("https://api.anthropic.com/api/oauth/usage");
  expect(calls[0]!.init?.redirect).toBe("error");
});
test("live usage schema distinguishes activity breakdown from scoped quota", () => {
  const data = {
    five_hour: { utilization: 100, resets_at: "2026-09-30T19:10:00.043688+00:00" },
    seven_day: { utilization: 41, resets_at: "2026-10-03T12:00:00.043744+00:00" },
    seven_day_sonnet: null,
    seven_day_breakdown: { rows: [{ display_name: "Claude Code", percent: 100 }] },
    limits: [
      { kind: "session", group: "session", percent: 100, resets_at: "2026-09-30T19:10:00Z" },
      { kind: "weekly_all", group: "weekly", percent: 41, resets_at: "2026-10-03T12:00:00Z" },
      {
        kind: "weekly_scoped",
        group: "weekly",
        percent: 21,
        scope: { model: { display_name: "Fable" } },
      },
    ],
  };
  const parsed = normalizeUsage(data);
  expect(parsed.map((w) => [w.label, w.usedPercent])).toEqual([
    ["Five hours", 100],
    ["Weekly", 41],
    ["Weekly · Fable", 21],
  ]);
  expect(parsed[0]?.resetsAt).toBe("2026-09-30T19:10:00.000Z");
  expect(normalizeUsage({ limits: data.limits })).toEqual(parsed);
});
test("file-store switch preserves MCP OAuth and user settings, writes private files, and uses native login", async () => {
  const home = await directory();
  const store = new NativeClaudeCredentialStore({ hostId: "test", home, platform: "linux" });
  await writeObject(join(home, ".claude", ".credentials.json"), {
    claudeAiOauth: oauth("old"),
    mcpOAuth: { server: "mcp-canary" },
  });
  await writeObject(join(home, ".claude.json"), {
    theme: "dark",
    oauthAccount: { emailAddress: "old" },
  });
  const secret = { oauth: oauth("new"), identity: { emailAddress: "new" } };
  await store.save("a".repeat(32), secret);
  await store.locked(() => store.activate(secret));
  expect((await store.readNative())?.accessToken).toBe("test-new");
  const doc = JSON.parse(await readFile(join(home, ".claude", ".credentials.json"), "utf8"));
  expect(doc.mcpOAuth).toEqual({ server: "mcp-canary" });
  expect(JSON.parse(await readFile(join(home, ".claude.json"), "utf8"))).toEqual({
    theme: "dark",
    oauthAccount: { emailAddress: "new" },
  });
  expect((await stat(join(home, ".claude", ".credentials.json"))).mode & 0o777).toBe(0o600);
  expect(await store.load("a".repeat(32))).toEqual(secret);
  await expect(store.load("../escape")).rejects.toThrow();
});

async function fixture() {
  let native = oauth("a");
  let incoming: ClaudeOAuth | undefined;
  const saved = new Map<string, ClaudeAccountSecret>();
  const switches: string[] = [];
  const quota = new Map([
    ["test-a", windows(100, 5)],
    ["test-b", windows(5, 10)],
  ]);
  const store: ClaudeCredentialStore = {
    locked: async (work) => work(),
    readNative: async () => native,
    readSsh: async () => incoming,
    activate: async (secret) => {
      native = structuredClone(secret.oauth);
      switches.push(native.accessToken);
    },
    save: async (id, s) => {
      saved.set(id, structuredClone(s));
    },
    load: async (id) => structuredClone(saved.get(id)),
    remove: async (id) => {
      saved.delete(id);
    },
  };
  const provider: ClaudeSubscriptionProvider = {
    identify: async (o) => ({
      id: (o.accessToken.includes("a") ? "a" : "b").repeat(32),
      email: o.accessToken,
      organizationId: o.accessToken,
      identity: { emailAddress: o.accessToken },
    }),
    usage: async (o) => {
      const value = quota.get(o.accessToken);
      if (!value) throw new ClaudeAccountError("unavailable", "network unavailable");
      return value;
    },
    refresh: async (o) => ({
      ...o,
      accessToken: `${o.accessToken}-renewed`,
      expiresAt: at + 3600_000,
    }),
  };
  const root = await directory();
  const service = new ClaudeSubscriptionsService({
    hostId: "test",
    directory: root,
    store,
    provider,
    now: () => at,
  });
  await service.capture("native");
  await service.importCredential(oauth("b"));
  return {
    service,
    store,
    provider,
    quota,
    switches,
    root,
    saved,
    setNative: (o: ClaudeOAuth) => {
      native = o;
    },
    setIncoming: (o: ClaudeOAuth) => {
      incoming = o;
    },
  };
}
test("automatic rotation changes native credentials once and public state/registry never contain secrets", async () => {
  const f = await fixture();
  await f.service.configure(true, 100);
  const state = await f.service.refresh(true);
  expect(state.accounts.find((a) => a.active)?.id).toBe("b".repeat(32));
  expect(f.switches).toEqual(["test-b"]);
  expect(state.lastSwitch?.reason).toBe("limit");
  await f.service.refresh(true);
  expect(f.switches).toHaveLength(1);
  const serialized =
    JSON.stringify(state) + (await readFile(join(f.root, "accounts.json"), "utf8"));
  expect(serialized).not.toContain("refresh-a");
  expect(serialized).not.toContain("accessToken");
});
test("both exhausted accounts remain unchanged and a reset must be confirmed by the provider", async () => {
  const f = await fixture();
  f.quota.set("test-b", windows(1, 100));
  await f.service.configure(true, 100);
  expect((await f.service.refresh(true)).phase).toBe("waiting_for_reset");
  expect(f.switches).toHaveLength(0);
  f.quota.set("test-b", windows(1, 2));
  await f.service.refresh(true);
  expect(f.switches).toEqual(["test-b"]);
});
test("a failed usage read prevents a switch, including manual switching", async () => {
  const f = await fixture();
  f.quota.delete("test-b");
  await f.service.configure(true, 100);
  const state = await f.service.refresh(true);
  expect(state.accounts.find((a) => a.id === "b".repeat(32))?.status).toBe("unknown");
  await expect(f.service.switchAccount("b".repeat(32))).rejects.toThrow("verified available quota");
  expect(f.switches).toHaveLength(0);
});
test("SSH import preserves the previous account and synchronizes the new native login", async () => {
  const f = await fixture();
  f.setIncoming(oauth("b"));
  const state = await f.service.capture("ssh");
  expect(f.saved.get("a".repeat(32))?.oauth.accessToken).toBe("test-a");
  expect(state.accounts.find((a) => a.active)?.id).toBe("b".repeat(32));
  expect(state.lastSwitch?.reason).toBe("ssh_login");
});
test("external credential changes during a switch are not overwritten", async () => {
  const f = await fixture();
  let locks = 0;
  f.store.locked = async (work) => {
    if (++locks === 1) f.setNative(oauth("external"));
    return work();
  };
  await expect(f.service.switchAccount("b".repeat(32))).rejects.toThrow("login changed");
  expect(f.switches).toHaveLength(0);
});
test("a committed single-use token refresh survives native-store failure and process restart", async () => {
  const f = await fixture();
  const expired = { ...oauth("a"), expiresAt: at - 1 };
  f.setNative(expired);
  f.saved.get("a".repeat(32))!.oauth = expired;
  let refreshes = 0;
  const originalRefresh = f.provider.refresh;
  f.provider.refresh = async (o) => {
    refreshes++;
    return originalRefresh(o);
  };
  const originalActivate = f.store.activate;
  f.store.activate = async () => {
    throw new Error("Keychain temporarily inaccessible");
  };
  expect((await f.service.refresh()).phase).toBe("unavailable");
  expect(f.saved.get("a".repeat(32))?.oauth.accessToken).toBe("test-a-renewed");
  expect(refreshes).toBe(1);
  f.store.activate = originalActivate;
  f.quota.set("test-a-renewed", windows(1, 3));
  const restarted = new ClaudeSubscriptionsService({
    hostId: "test",
    directory: f.root,
    store: f.store,
    provider: f.provider,
    now: () => at,
  });
  const state = await restarted.refresh();
  expect(refreshes).toBe(1);
  expect(state.accounts.find((a) => a.active)?.status).toBe("ready");
  expect(f.switches).toEqual(["test-a-renewed"]);
});
test("first SSH import can replace an expired unregistered desktop login without misidentifying it", async () => {
  const f = await fixture();
  f.saved.clear();
  const expired = { ...oauth("a"), expiresAt: at - 1 };
  f.setNative(expired);
  f.setIncoming(oauth("b"));
  const initial = new ClaudeSubscriptionsService({
    hostId: "test",
    directory: await directory(),
    store: f.store,
    provider: f.provider,
    now: () => at,
  });
  const state = await initial.capture("ssh");
  expect(state.accounts.map((a) => a.id)).toEqual(["b".repeat(32)]);
  expect(state.accounts[0]?.active).toBe(true);
  expect(
    [...f.saved.values()].some(
      (s) => s.identity.recoveryOnly === true && s.oauth.accessToken === expired.accessToken,
    ),
  ).toBe(true);
  expect(f.switches).toEqual(["test-b"]);
});
