import { afterEach, expect, test } from "bun:test";
import type { ClaudeProfileSnapshot } from "@agent-canvas/shared";
import { loadClaudeProfileStatus, checkClaudeProfile } from "./client-claude-profiles";
import {
  createProviderInstance,
  updateProviderInstance,
  deleteProviderInstance,
  loadAllProviderInstances,
} from "./client";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
function snapshot(hostId: string): ClaudeProfileSnapshot {
  const profile = { hostId, instanceId: "same-slug" };
  return {
    protocolVersion: 1,
    profile,
    configRevision: "revision",
    identity: {
      profile,
      configRevision: "revision",
      transport: "claude-sdk",
      configDirectory: "/account",
      configDirectoryOverride: true,
      credentialScopeKey: "scope",
      continuationKey: "claude:home:/account",
      authMode: "subscription",
    },
    cwd: "/workspace",
    account: { state: "unknown" },
    quota: { state: "unknown" },
  };
}
test("host-scoped catalog mutations use new paths that old gateways cannot interpret as local operations", async () => {
  const calls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    calls.push(url);
    return Response.json({});
  }) as unknown as typeof fetch;
  await loadAllProviderInstances("remote");
  await createProviderInstance({
    id: "work",
    hostId: "remote",
    kind: "claude-code",
    transport: "claude-sdk",
    label: "Work",
  });
  await updateProviderInstance("work", { label: "Renamed" }, "remote");
  await deleteProviderInstance("work", "remote");
  expect(calls).toEqual([
    "/api/hosts/remote/provider-instances?scope=all",
    "/api/hosts/remote/provider-instances",
    "/api/hosts/remote/provider-instances/work",
    "/api/hosts/remote/provider-instances/work",
  ]);
});
test("Claude status clients preserve host, profile, workspace, and cancellation across the route boundary", async () => {
  const calls: { path: string; method?: string; body?: unknown; signal?: AbortSignal | null }[] =
    [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({
      path: url,
      method: init?.method,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      signal: init?.signal,
    });
    return Response.json({
      ...snapshot(new URL(url, "http://daemon").searchParams.get("hostId")!),
      contextId:
        init?.method === "POST"
          ? JSON.parse(String(init.body)).contextId
          : (new URL(url, "http://daemon").searchParams.get("contextId") ?? undefined),
    });
  }) as typeof fetch;
  await loadClaudeProfileStatus({ hostId: "host-a", instanceId: "same-slug" }, "ctx-a");
  const abort = new AbortController();
  await checkClaudeProfile({ hostId: "host-b", instanceId: "same-slug" }, "ctx-b", abort.signal);
  expect(calls).toEqual([
    {
      path: "/api/provider-instances/same-slug/claude-status?hostId=host-a&contextId=ctx-a",
      method: "GET",
      body: undefined,
      signal: undefined,
    },
    {
      path: "/api/provider-instances/same-slug/claude-status?hostId=host-b",
      method: "POST",
      body: { contextId: "ctx-b" },
      signal: abort.signal,
    },
  ]);
});
test("status callers retain typed errors and refuse another host's snapshot for the same slug", async () => {
  globalThis.fetch = (async () => Response.json(snapshot("wrong-host"))) as unknown as typeof fetch;
  await expect(
    loadClaudeProfileStatus({ hostId: "intended", instanceId: "same-slug" }),
  ).rejects.toMatchObject({
    status: 409,
    failure: { code: "identity_changed", operation: "read" },
  });
  globalThis.fetch = (async () =>
    Response.json(
      {
        error: "Host is read-only.",
        failure: { code: "forbidden", operation: "check", message: "Host is read-only." },
      },
      { status: 403 },
    )) as unknown as typeof fetch;
  await expect(
    checkClaudeProfile({ hostId: "intended", instanceId: "same-slug" }),
  ).rejects.toMatchObject({ status: 403, failure: { code: "forbidden", operation: "check" } });
});

test("status observations from another workspace cannot populate the requested profile cache", async () => {
  globalThis.fetch = (async () =>
    Response.json({ ...snapshot("owner"), contextId: "wrong-context" })) as unknown as typeof fetch;
  await expect(
    loadClaudeProfileStatus({ hostId: "owner", instanceId: "same-slug" }, "intended-context"),
  ).rejects.toMatchObject({
    status: 409,
    failure: { code: "identity_changed", operation: "read" },
  });
});
