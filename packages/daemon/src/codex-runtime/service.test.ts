import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CodexRuntimeInstallation, CodexRuntimeManifest } from "@agent-canvas/shared";
import { CodexRuntimeService } from "./service";
import { codexTarget } from "./releases";
import { leaseCodexRuntime, setCodexIdentityResolver } from "./processes";

const roots: string[] = [],
  databases: Database[] = [],
  services: CodexRuntimeService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) service.stop();
  for (const db of databases.splice(0)) db.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  setCodexIdentityResolver(undefined);
});
const runtime = (
  source: CodexRuntimeInstallation["source"],
  version = "0.160.0",
): CodexRuntimeInstallation => ({
  id: `${source}-${version}`,
  source,
  version,
  executable: `/fixture/${source}/${version}/codex`,
  fingerprint: version,
  generation: version,
  usable: true,
});
const manifest = (version = "0.161.0"): CodexRuntimeManifest => ({
  schema: 1,
  adapter: 1,
  publishedAt: new Date().toISOString(),
  releases: [
    {
      version,
      target: codexTarget(),
      url: `https://github.com/openai/codex/releases/download/rust-v${version}/codex-package-${codexTarget()}.tar.gz`,
      sha256: "a".repeat(64),
      executableSha256: version,
      executable: "bin/codex",
      acceptanceSha256: "b".repeat(64),
    },
  ],
});
async function fixture(
  overrides: Partial<ConstructorParameters<typeof CodexRuntimeService>[0]> = {},
) {
  const root = await mkdtemp(join(tmpdir(), "canvas-registry-test-"));
  roots.push(root);
  const db = new Database(":memory:");
  databases.push(db);
  db.exec("CREATE TABLE codex_runtime_state(host_id TEXT PRIMARY KEY, value_json TEXT NOT NULL)");
  const options = {
    db,
    hostId: "fixture",
    directory: root,
    register: false,
    authEnvironment: () => ({}),
    discover: async () => [runtime("desktop"), runtime("external")],
    refreshSessions: async () => [],
    manifest: async () => manifest(),
    ...overrides,
  };
  const service = new CodexRuntimeService(options);
  services.push(service);
  await service.start(false);
  return { service, root, db, options };
}
async function settled(service: CodexRuntimeService) {
  for (let count = 0; count < 200; count++) {
    if (!service.state().jobs.some((job) => job.state === "queued" || job.state === "running"))
      return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Registry job did not settle.");
}

test("initial selection prefers desktop and persists the working source", async () => {
  const f = await fixture();
  expect(f.service.selected()?.source).toBe("desktop");
  f.service.act({ action: "configure", selectedId: runtime("external").id });
  await settled(f.service);
  const next = new CodexRuntimeService(f.options);
  services.push(next);
  await next.start(false);
  expect(next.selected()?.source).toBe("external");
});
test("missing selection stays unavailable instead of silently changing sources", async () => {
  let items = [runtime("desktop"), runtime("external")];
  const f = await fixture({ discover: async () => items });
  items = [runtime("external")];
  await f.service.discover(false);
  expect(f.service.selected()).toBeUndefined();
  expect(f.service.state().settings.selectedId).toBe(runtime("desktop").id);
});
test("an explicit refresh retries the same waiting job as soon as activity clears", async () => {
  let busy = true;
  const f = await fixture({ refreshSessions: async () => (busy ? ["active-chat"] : []) });
  const initial = f.service.act({ action: "refresh" });
  await settled(f.service);
  expect(f.service.state().jobs.find((job) => job.id === initial.jobId)?.state).toBe("waiting");
  busy = false;
  expect(f.service.act({ action: "refresh" }).jobId).toBe(initial.jobId);
  await settled(f.service);
  expect(f.service.state().jobs).toHaveLength(1);
  expect(f.service.state().jobs[0]?.state).toBe("completed");
});
test("manual discovery of a replaced executable schedules an owned safe refresh", async () => {
  let installed = runtime("desktop");
  let refreshed = 0;
  const f = await fixture({
    discover: async () => [installed],
    refreshSessions: async () => {
      refreshed++;
      return [];
    },
  });
  installed = {
    ...installed,
    version: "0.161.0",
    generation: "replacement",
    fingerprint: "replacement",
  };
  f.service.act({ action: "discover" });
  await settled(f.service);
  expect(f.service.selected()?.version).toBe("0.161.0");
  expect(refreshed).toBe(1);
  expect(f.service.state().jobs.find((job) => job.action === "refresh")?.state).toBe("completed");
});
test("a removed or externally downgraded selection retains its version floor after restart", async () => {
  let installed = [runtime("desktop", "0.170.0")];
  const f = await fixture({
    discover: async () => installed,
    manifest: async () => manifest("0.160.0"),
  });
  const id = installed[0]!.id;
  installed = [];
  await f.service.discover(false);
  const restarted = new CodexRuntimeService(f.options);
  services.push(restarted);
  await restarted.start(false);
  restarted.act({ action: "setup" });
  await settled(restarted);
  expect(restarted.state().jobs[0]?.error).toContain("downgrades are disabled");
  installed = [{ ...runtime("desktop", "0.160.0"), id }];
  await restarted.discover(false);
  expect(restarted.selected()).toBeUndefined();
  expect(() => restarted.act({ action: "configure", selectedId: id })).toThrow("older than");
});
test("concurrent setup is serialized and cancellation keeps the previous selection", async () => {
  let calls = 0;
  const f = await fixture({
    install: async (_dir, _release, signal) => {
      calls++;
      await new Promise<never>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
      );
      return runtime("managed");
    },
  });
  const first = f.service.act({ action: "setup" });
  expect(f.service.act({ action: "setup" }).jobId).toBe(first.jobId);
  await new Promise((resolve) => setTimeout(resolve, 10));
  f.service.act({ action: "cancel", jobId: first.jobId! });
  await settled(f.service);
  expect(calls).toBe(1);
  expect(f.service.selected()?.source).toBe("desktop");
  expect(f.service.state().jobs.find((job) => job.id === first.jobId)?.state).toBe("cancelled");
});
test("offline update attempts are persisted and installation remains intact", async () => {
  const f = await fixture({
    discover: async () => [runtime("managed")],
    manifest: async () => {
      throw new Error("sensitive native failure");
    },
  });
  f.service.act({ action: "check" });
  await settled(f.service);
  expect(f.service.selected()?.version).toBe("0.160.0");
  expect(f.service.state().settings.lastCheckedAt).toBeTruthy();
  expect(JSON.stringify(f.service.state())).not.toContain("sensitive native failure");
  expect(f.service.state().jobs.at(-1)?.state).toBe("failed");
});
for (const scenario of ["current", "updates-disabled", "offline"] as const) {
  test(`managed Check now refreshes native account status when ${scenario}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "canvas-account-check-test-"));
    roots.push(root);
    const accountFile = join(root, "signed-in");
    const executable = join(root, "codex");
    await writeFile(accountFile, "false");
    // A protocol fixture exercises the service's spawned account/read boundary.
    // Real Codex acceptance is run separately; this is deterministic unit coverage.
    await writeFile(
      executable,
      `#!${process.execPath}\nimport { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.id === undefined) continue;
  const result = message.method === "account/read"
    ? { account: readFileSync(${JSON.stringify(accountFile)}, "utf8") === "true" ? { type: "chatgpt" } : null, requiresOpenaiAuth: true }
    : {};
  console.log(JSON.stringify({ id: message.id, result }));
}\n`,
      { mode: 0o700 },
    );
    const selected = { ...runtime("managed"), executable };
    let installs = 0;
    const f = await fixture({
      discover: async () => [selected],
      authEnvironment: () => process.env,
      manifest: async () => {
        if (scenario === "offline") throw new Error("offline");
        return manifest(scenario === "current" ? selected.version : "0.161.0");
      },
      install: async () => {
        installs++;
        throw new Error("No installation should be needed.");
      },
    });
    expect(f.service.state().account).toBe("signed_out");
    if (scenario === "updates-disabled")
      f.service.act({ action: "configure", automaticUpdates: false });
    await writeFile(accountFile, "true");
    const action = f.service.act({ action: "check" });
    await settled(f.service);
    expect(f.service.state().account).toBe("signed_in");
    expect(f.service.selected()?.id).toBe(selected.id);
    expect(installs).toBe(0);
    expect(f.service.state().jobs.find((job) => job.id === action.jobId)?.state).toBe(
      scenario === "offline" ? "failed" : "completed",
    );
  });
}
test("automatic checks never modify desktop or external ownership", async () => {
  let installs = 0;
  const f = await fixture({
    install: async () => {
      installs++;
      return runtime("managed");
    },
  });
  f.service.act({ action: "check" });
  await settled(f.service);
  f.service.act({ action: "configure", selectedId: runtime("external").id });
  await settled(f.service);
  f.service.act({ action: "check" });
  await settled(f.service);
  expect(installs).toBe(0);
});
test("pinned downgrade is refused and busy chats produce a waiting refresh job", async () => {
  let installs = 0;
  const f = await fixture({
    discover: async () => [runtime("managed")],
    manifest: async () => manifest("0.159.0"),
    install: async () => {
      installs++;
      return runtime("managed", "0.159.0");
    },
    refreshSessions: async () => ["busy-chat"],
  });
  f.service.act({ action: "setup" });
  await settled(f.service);
  expect(installs).toBe(0);
  expect(f.service.state().jobs.at(-1)?.error).toContain("downgrade");
  f.service.act({ action: "refresh" });
  await settled(f.service);
  expect(f.service.state().jobs.at(-1)?.state).toBe("waiting");
});
test("restart recovers interrupted jobs and removes abandoned staging directories", async () => {
  const f = await fixture();
  await mkdir(join(f.root, ".staging-interrupted"));
  f.db.prepare("UPDATE codex_runtime_state SET value_json = ?").run(
    JSON.stringify({
      settings: f.service.state().settings,
      jobs: [
        {
          id: "interrupted",
          action: "setup",
          state: "running",
          login: { url: "https://auth.openai.com/private" },
        },
      ],
    }),
  );
  const restarted = new CodexRuntimeService(f.options);
  services.push(restarted);
  await restarted.start(false);
  expect(restarted.state().jobs[0]?.state).toBe("failed");
  expect(restarted.state().jobs[0]?.login).toBeUndefined();
  expect(await readdir(f.root)).not.toContain(".staging-interrupted");
});
test("leases retain their launch identity after the installed runtime changes", () => {
  let selected = runtime("managed");
  setCodexIdentityResolver(() => selected);
  const lease = leaseCodexRuntime({}, selected.executable, "chat");
  try {
    selected = runtime("managed", "0.161.0");
    expect(lease.identity.version).toBe("0.160.0");
    expect(lease.identity.generation).toBe("0.160.0");
  } finally {
    lease.release();
  }
});

test("manual managed updates preserve an explicitly disabled automatic-update preference", async () => {
  let items = [runtime("managed")];
  const f = await fixture({
    discover: async () => items,
    install: async () => {
      items = [runtime("managed", "0.161.0"), ...items];
      return items[0]!;
    },
  });
  f.service.act({ action: "configure", automaticUpdates: false });
  await settled(f.service);
  f.service.act({ action: "check" });
  await settled(f.service);
  expect(f.service.selected()?.version).toBe("0.160.0");
  f.service.act({ action: "update" });
  await settled(f.service);
  expect(f.service.selected()?.version).toBe("0.161.0");
  expect(f.service.state().settings.automaticUpdates).toBe(false);
});
test("shutdown settles cancellation before the database closes", async () => {
  const f = await fixture({
    install: async (_dir, _release, signal) => {
      await new Promise<never>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
      );
      return runtime("managed");
    },
  });
  f.service.act({ action: "setup" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  await f.service.shutdown();
  expect(f.service.state().jobs.at(-1)?.state).toBe("cancelled");
  expect(() => f.service.act({ action: "discover" })).toThrow("stopping");
});
