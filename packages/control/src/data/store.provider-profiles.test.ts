import { expect, test } from "bun:test";
import type { ProviderInstanceRecord } from "@agent-canvas/shared";
import { FleetStore } from "./store";

const profile = (hostId: string, enabled = true): ProviderInstanceRecord => ({
  id: "work",
  hostId,
  kind: "claude-code",
  transport: "claude-sdk",
  label: hostId,
  config: {},
  enabled,
  createdAt: "",
  updatedAt: "",
});
const response = (instances: ProviderInstanceRecord[]) =>
  new Response(JSON.stringify({ instances }), { headers: { "content-type": "application/json" } });

test("catalog mutations preserve other hosts and disabled profiles without mixing equal slugs", async () => {
  const original = globalThis.fetch;
  const store = new FleetStore();
  const paths: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    paths.push(path);
    return response([
      profile(path.includes("/hosts/remote/") ? "remote" : "local", init?.method !== "PATCH"),
    ]);
  }) as typeof fetch;
  try {
    await store.loadProviderInstances("local");
    await store.loadProviderInstances("remote");
    expect(store.allProviderInstances.map((p) => p.hostId)).toEqual(["local", "remote"]);
    await store.updateProviderInstance("work", { enabled: false }, "remote");
    expect(store.allProviderInstances.find((p) => p.hostId === "remote")?.enabled).toBe(false);
    expect(store.snapshot.providerInstances?.map((p) => p.hostId)).toEqual(["local"]);
    expect(paths[2]).toBe("/api/hosts/remote/provider-instances/work");
  } finally {
    globalThis.fetch = original;
  }
});

test("an older catalog read cannot overwrite a completed mutation", async () => {
  const original = globalThis.fetch;
  let finish!: (value: Response) => void;
  const store = new FleetStore();
  globalThis.fetch = ((_: RequestInfo | URL, init?: RequestInit) =>
    init?.method === "PATCH"
      ? Promise.resolve(response([profile("remote", false)]))
      : new Promise<Response>((resolve) => {
          finish = resolve;
        })) as typeof fetch;
  try {
    const pending = store.loadProviderInstances("remote");
    await store.updateProviderInstance("work", { enabled: false }, "remote");
    finish(response([profile("remote")]));
    await pending;
    expect(store.allProviderInstances[0]?.enabled).toBe(false);
  } finally {
    globalThis.fetch = original;
  }
});

test("a late mutation response reconciles the host instead of undoing a newer mutation", async () => {
  const original = globalThis.fetch;
  const pending: ((response: Response) => void)[] = [];
  const store = new FleetStore();
  const latest = { ...profile("remote"), label: "Latest" };
  globalThis.fetch = ((_: RequestInfo | URL, init?: RequestInit) =>
    init?.method === "PATCH"
      ? new Promise<Response>((resolve) => pending.push(resolve))
      : Promise.resolve(response([latest]))) as typeof fetch;
  try {
    const first = store.updateProviderInstance("work", { label: "Earlier" }, "remote");
    const second = store.updateProviderInstance("work", { label: "Latest" }, "remote");
    pending[1]!(response([latest]));
    await second;
    pending[0]!(response([{ ...latest, label: "Earlier" }]));
    await first;
    expect(store.allProviderInstances[0]?.label).toBe("Latest");
  } finally {
    globalThis.fetch = original;
  }
});
