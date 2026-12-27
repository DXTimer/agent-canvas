import { afterEach, expect, test } from "bun:test";
import { continueProviderProfile, loadProviderContinuation } from "./client-provider-continuation";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });
const state = (hostId = "owner", activeProviderInstanceId = "personal") => ({ protocolVersion: 1, hostId, activeProviderInstanceId, available: true, targets: [] });

test("continuation reads reject another host and an unsupported protocol", async () => {
  globalThis.fetch = (async () => Response.json(state("other"))) as unknown as typeof fetch;
  await expect(loadProviderContinuation({ sessionId: "session", hostId: "owner" })).rejects.toThrow("different execution host");
  globalThis.fetch = (async () => Response.json({ ...state(), protocolVersion: 2 })) as unknown as typeof fetch;
  await expect(loadProviderContinuation({ sessionId: "session", hostId: "owner" })).rejects.toThrow();
});

test("continuation keeps cancellation and identity expectations and reads the actual promoted binding", async () => {
  const calls: { path: string; init?: RequestInit }[] = [];
  globalThis.fetch = (async (path: string, init?: RequestInit) => { calls.push({ path, init }); return Response.json(init?.method === "POST" ? { binding: {} } : state("owner", "confirmed-profile")); }) as unknown as typeof fetch;
  const controller = new AbortController();
  const input = { providerInstanceId: "requested-profile", expectedProviderInstanceId: "personal", expectedAdapterSessionId: "native-id" };
  const actual = await continueProviderProfile({ sessionId: "session/encoded", hostId: "owner" }, input, controller.signal);
  expect(actual.activeProviderInstanceId).toBe("confirmed-profile");
  expect(calls.map((call) => call.path)).toEqual(["/api/sessions/session%2Fencoded/provider-continuation", "/api/sessions/session%2Fencoded/provider-continuation"]);
  expect(JSON.parse(String(calls[0]?.init?.body))).toEqual(input);
  expect(calls.every((call) => call.init?.signal === controller.signal)).toBe(true);
});

test("a rejected continuation never performs a success read or invents a promotion", async () => {
  let count = 0;
  globalThis.fetch = (async () => { count++; return Response.json({ error: "Native readiness failed", failure: { code: "provider_unavailable", operation: "continue", message: "Native readiness failed" } }, { status: 409 }); }) as unknown as typeof fetch;
  await expect(continueProviderProfile({ sessionId: "session", hostId: "owner" }, { providerInstanceId: "work", expectedProviderInstanceId: "personal", expectedAdapterSessionId: "native" }, new AbortController().signal)).rejects.toThrow("Native readiness failed");
  expect(count).toBe(1);
});
