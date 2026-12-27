import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  realpathSync,
  readFileSync,
  existsSync,
  rmSync,
} from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { Database } from "bun:sqlite";
import { createBackupActions } from "../packages/daemon/src/backup/actions";
import type {
  AutomationDefinition,
  AutomationInput,
  AutomationRun,
  SessionRecord,
} from "@agent-canvas/shared";

// These checks use compiled daemons, real shell processes, Git worktrees,
// authenticated host connections and the installed Codex app-server harness.
const repoRoot = resolve(".");
const binary = join(repoRoot, "dist/agent-canvas-daemon");
const cliBinary = join(repoRoot, "dist/agent-canvas");
const root = realpathSync(mkdtempSync(join(tmpdir(), "canvas-automation-operations-")));
const workspace = join(root, "repo");
mkdirSync(workspace);
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd: workspace,
    encoding: "utf8",
  }).trim();
git("init", "-b", "main");
git("config", "user.email", "acceptance@example.test");
git("config", "user.name", "Acceptance");
mkdirSync(join(workspace, ".wt"));
writeFileSync(join(workspace, ".wt/worktrees.json"), "{}\n");
writeFileSync(join(workspace, "README.md"), "Disposable acceptance workspace.\n");
writeFileSync(join(workspace, ".gitignore"), ".agent-canvas/\n.claude/\n");
git("add", ".");
git("commit", "-m", "Initial acceptance workspace");
execFileSync("git", ["init", "--bare", join(root, "origin.git")], { stdio: "ignore" });
git("remote", "add", "origin", join(root, "origin.git"));
git("push", "-u", "origin", "main");
const baseCommit = git("rev-parse", "HEAD");
const model =
  process.env.AGENT_CANVAS_AUTOMATION_CODEX_MODEL ??
  readFileSync(join(homedir(), ".codex/config.toml"), "utf8").match(/^model\s*=\s*"([^"]+)"/m)?.[1];
const daemons: Array<{
  process?: ReturnType<typeof spawn>;
  url: string;
  port: number;
  data: string;
  output: string;
  external?: boolean;
}> = [];
const scenarios: unknown[] = [];
const phase = process.env.AGENT_CANVAS_AUTOMATION_PHASE ?? "all";
const acceptanceProvider =
  process.env.AGENT_CANVAS_AUTOMATION_PROVIDER === "claude-sdk" ? "claude-sdk" : "codex-app-server";
const acceptanceAdapter = acceptanceProvider === "claude-sdk" ? "claude-code" : "codex-cli";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function wait<T>(
  label: string,
  action: () => Promise<T | undefined | false>,
  timeout = 180_000,
): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await action();
    if (value) return value;
    await sleep(250);
  }
  throw new Error(`Timed out: ${label}\n${daemons.map((d) => d.output.slice(-3000)).join("\n")}`);
}
async function request<T = any>(
  daemon: (typeof daemons)[number],
  path: string,
  method = "GET",
  body?: unknown,
): Promise<T> {
  const response = await fetch(`${daemon.url}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body !== undefined || method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(`${method} ${path}: ${JSON.stringify(result)}`);
  return result as T;
}
async function createDaemon(name: string) {
  if (name === "remote" && process.env.AGENT_CANVAS_AUTOMATION_REMOTE_URL) {
    const daemon = {
      url: process.env.AGENT_CANVAS_AUTOMATION_REMOTE_URL,
      port: Number(new URL(process.env.AGENT_CANVAS_AUTOMATION_REMOTE_URL).port),
      data: "external",
      output: "",
      external: true,
    };
    daemons.push(daemon);
    return daemon;
  }
  const port = await new Promise<number>((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
  const daemon = {
    url: `http://127.0.0.1:${port}`,
    port,
    data: join(root, name),
    output: "",
    process: undefined as ReturnType<typeof spawn> | undefined,
  };
  daemons.push(daemon);
  await start(daemon);
  return daemon;
}
async function start(daemon: (typeof daemons)[number]) {
  daemon.output = "";
  daemon.process = spawn(binary, [], {
    cwd: workspace,
    detached: true,
    env: {
      ...process.env,
      AGENT_CANVAS_HOST_ID: `automation-acceptance-${daemon.data.split("/").at(-1)}`,
      AGENT_CANVAS_DAEMON_PORT: String(daemon.port),
      AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
      AGENT_CANVAS_DATA_DIR: daemon.data,
      AGENT_CANVAS_ALLOWED_ROOTS: root,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [daemon.process.stdout, daemon.process.stderr])
    stream?.on("data", (data) => {
      daemon.output = `${daemon.output}${data}`.slice(-20_000);
    });
  await wait(
    "daemon boot",
    async () => {
      try {
        return await request(daemon, "/api/snapshot?scope=local");
      } catch {
        return false;
      }
    },
    30_000,
  );
}
async function stop(daemon: (typeof daemons)[number], crash = false) {
  if (daemon.external) return;
  if (!daemon.process?.pid) return;
  const exited = new Promise((resolve) => daemon.process!.once("exit", resolve));
  daemon.process.kill(crash ? "SIGKILL" : "SIGTERM");
  await Promise.race([exited, sleep(5000)]);
  try {
    process.kill(-daemon.process.pid, "SIGKILL");
  } catch {
    /* Process group has already exited. */
  }
}
async function setup(daemon: (typeof daemons)[number]) {
  const sourceWorkspace = daemon.external
    ? process.env.AGENT_CANVAS_AUTOMATION_REMOTE_WORKSPACE!
    : workspace;
  const snapshot = await request(daemon, "/api/snapshot?scope=local");
  await request(daemon, "/api/projects", "POST", {
    name: "Automation acceptance",
    source: { kind: "local", path: sourceWorkspace },
    deployments: [{ hostId: snapshot.host.id, path: sourceWorkspace }],
  });
  if (model)
    await request(daemon, "/api/provider-instances/codex-app-server", "PATCH", {
      config: { model },
      enabled: true,
    });
  return (await request(daemon, "/api/snapshot?scope=local")).contexts.find(
    (c: { path: string }) => c.path === sourceWorkspace,
  );
}
async function latest(daemon: (typeof daemons)[number], automationId: string, id: string) {
  return (
    await request<{ runs: AutomationRun[] }>(daemon, `/api/automations/${automationId}/runs`)
  ).runs.find((r) => r.id === id);
}
async function completed(daemon: (typeof daemons)[number], automationId: string, id: string) {
  return wait("native automation completion", async () => {
    const run = await latest(daemon, automationId, id);
    if (run && ["failed", "needs_attention", "skipped", "cancelled"].includes(run.state))
      throw new Error(`Run ${id}: ${run.reason}`);
    return run?.state === "completed" ? run : undefined;
  });
}
async function run(daemon: (typeof daemons)[number], automation: AutomationDefinition) {
  const { run } = await request<{ run: AutomationRun }>(
    daemon,
    `/api/automations/${automation.id}/run`,
    "POST",
  );
  return completed(daemon, automation.id, run.id);
}
async function create(daemon: (typeof daemons)[number], input: AutomationInput) {
  return (
    await request<{ automation: AutomationDefinition }>(daemon, "/api/automations", "POST", input)
  ).automation;
}
async function session(daemon: (typeof daemons)[number], id: string): Promise<SessionRecord> {
  return (await request(daemon, "/api/snapshot?scope=local")).sessions.find(
    (s: SessionRecord) => s.id === id,
  );
}
function cli(daemon: (typeof daemons)[number], ...args: string[]) {
  return JSON.parse(
    execFileSync(cliBinary, ["automations", ...args, "--daemon", daemon.url], { encoding: "utf8" }),
  );
}
try {
  const owner = await createDaemon("owner");
  const context = await setup(owner);
  console.log(`Acceptance daemon: ${owner.url}; state: ${owner.data}`);
  const input: AutomationInput = {
    name: "Operations acceptance",
    prompt: "Reply OK. Do not modify files. Report no_change using automation_report.",
    target: {
      kind: "job",
      contextId: context.id,
      providerInstanceId: acceptanceProvider,
      runtimeAdapter: acceptanceAdapter,
      workspace: "existing",
      launchOptions: { runtimeMode: "full-access" },
    },
    schedule: { kind: "interval", everyMs: 3_600_000 },
    enabled: false,
  };
  if (["all", "backup"].includes(phase)) {
    const definition = await create(owner, input);
    const finished = await run(owner, definition);
    const bundle = await request(owner, "/api/backups/export", "POST", { scope: "local" });
    assert.ok(bundle.tables.automations.some((r: any) => r.id === definition.id));
    assert.ok(bundle.tables.automation_runs.some((r: any) => r.id === finished.id));
    const restored = await createDaemon("restored");
    // A clean restore replaces the daemon's seeded default Canvas. A merge into
    // a different fresh install correctly refuses that unrelated identity collision.
    const restoredHost = (await request(restored, "/api/snapshot?scope=local")).host.id;
    await stop(restored);
    const restoreDb = new Database(join(restored.data, "agent-canvas.sqlite"));
    try {
      createBackupActions({
        db: restoreDb,
        dataDir: restored.data,
        localHostId: restoredHost,
        daemonVersion: "acceptance",
        now: () => new Date().toISOString(),
        assertLocalWritable: () => {},
      }).replacePortableState(bundle);
    } finally {
      restoreDb.close();
    }
    await start(restored);
    const copy = (await request(restored, `/api/automations/${definition.id}`)).automation;
    assert.equal(copy.status, "paused");
    assert.equal(copy.starts, 1);
    const history = (await request(restored, `/api/automations/${definition.id}/runs`)).runs;
    assert.equal(history[0].id, finished.id);
    assert.equal(history[0].state, "completed");
    assert.equal(history[0].providerTurnId, finished.providerTurnId);
    assert.equal(history[0].result.outcome, "no_change");
    await stop(restored);
    await start(restored);
    assert.equal(
      (await request(restored, `/api/automations/${definition.id}/runs`)).runs.length,
      1,
    );
    await request(restored, "/api/backups/import", "POST", { bundle });
    assert.equal(
      (await request(restored, `/api/automations/${definition.id}/runs`)).runs.length,
      1,
    );
    scenarios.push({
      scenario: "live-backup-roundtrip",
      provider: acceptanceProvider,
      runId: finished.id,
      nativeTurnId: finished.providerTurnId,
      restoredPaused: true,
      nativeHistoryPreserved: true,
      restartDidNotReplay: true,
      mergeIdempotent: true,
    });
    await request(owner, `/api/sessions/${finished.sessionId}/stop`, "POST");
    console.log(
      `PASS ${acceptanceProvider}: live HTTP backup export, clean portable restore, HTTP import idempotence, paused native history and restart.`,
    );
  }
  if (["all", "empty-workspace"].includes(phase)) {
    const empty = join(root, "unborn-repo");
    mkdirSync(empty);
    execFileSync("git", ["init", "-b", "main", empty], { stdio: "ignore" });
    const snap = await request(owner, "/api/snapshot?scope=local");
    await request(owner, "/api/projects", "POST", {
      name: "Unborn acceptance",
      source: { kind: "local", path: empty },
      deployments: [{ hostId: snap.host.id, path: empty }],
    });
    const target = (await request(owner, "/api/snapshot?scope=local")).contexts.find(
      (c: any) => c.path === empty,
    );
    const definition = await create(owner, {
      ...input,
      target: { ...input.target, contextId: target.id },
    });
    const finished = await run(owner, definition);
    assert.equal(finished.startingCommit, undefined);
    assert.equal(finished.result?.outcome, "no_change");
    scenarios.push({
      scenario: "existing-unborn-git-workspace",
      provider: acceptanceProvider,
      runId: finished.id,
      nativeTurnId: finished.providerTurnId,
      optionalStartingCommit: true,
    });
    await request(owner, `/api/sessions/${finished.sessionId}/stop`, "POST");
    console.log(
      `PASS ${acceptanceProvider}: real existing workspace without a Git starting commit.`,
    );
  }
  if (["all", "timing"].includes(phase)) {
    // Let real wall time elapse with the daemon down. Both occurrences are
    // genuinely missed, rather than inserting invented delivery receipts.
    const dueAt = new Date(Date.now() + 5000).toISOString();
    const missed = await create(owner, {
      ...input,
      name: "Missed once",
      enabled: true,
      schedule: { kind: "once", at: dueAt },
    });
    const catchup = await create(owner, {
      ...input,
      name: "Catch up once",
      enabled: true,
      schedule: { kind: "once", at: dueAt },
      missedRuns: { policy: "latest", graceMinutes: 30 },
    });
    await stop(owner);
    console.log("Waiting through the real 60-second missed-run allowance with the daemon stopped.");
    await sleep(70_000);
    await start(owner);
    const skipped = await wait("missed once completed", async () => {
      const definition = (await request(owner, `/api/automations/${missed.id}`)).automation;
      const history = (await request(owner, `/api/automations/${missed.id}/runs`)).runs;
      return definition.status === "completed" && history[0]?.state === "skipped"
        ? history[0]
        : undefined;
    });
    const caught = await wait("latest catchup real turn", async () => {
      const history = (await request(owner, `/api/automations/${catchup.id}/runs`)).runs;
      if (history[0]?.state === "failed") throw new Error(history[0].reason);
      return history[0]?.state === "completed" ? history[0] : undefined;
    });
    assert.equal(skipped.dueAt, dueAt);
    assert.equal(caught.dueAt, dueAt);
    assert.equal((await request(owner, `/api/automations/${catchup.id}/runs`)).runs.length, 1);
    scenarios.push({
      scenario: "real-offline-missed-once-and-catchup",
      provider: acceptanceProvider,
      skipped: skipped.id,
      catchup: caught.id,
      nativeTurnId: caught.providerTurnId,
      offlineSeconds: 70,
    });
    await request(owner, `/api/sessions/${caught.sessionId}/stop`, "POST");

    const limited = await create(owner, {
      ...input,
      maxStarts: 1,
      precheck: { command: "exit 1" },
    });
    const { run: prechecked } = await request(owner, `/api/automations/${limited.id}/run`, "POST");
    await wait(
      "limit precheck skipped",
      async () => (await latest(owner, limited.id, prechecked.id))?.state === "skipped",
    );
    assert.equal((await request(owner, `/api/automations/${limited.id}`)).automation.starts, 0);
    const edited = await request(owner, `/api/automations/${limited.id}`, "PUT", {
      ...input,
      maxStarts: 1,
      expectedRevision: 1,
    });
    const once = await run(owner, edited.automation);
    await wait(
      "attempt limit completed",
      async () =>
        (await request(owner, `/api/automations/${limited.id}`)).automation.status === "completed",
    );
    scenarios.push({
      scenario: "real-dispatch-limit-precheck-and-manual",
      provider: acceptanceProvider,
      nativeTurnId: once.providerTurnId,
      starts: 1,
    });
    await request(owner, `/api/sessions/${once.sessionId}/stop`, "POST");

    const overlap = await create(owner, {
      ...input,
      prompt:
        "First use your shell to run sleep 12. Then report no_change using automation_report.",
    });
    const { run: first } = await request(owner, `/api/automations/${overlap.id}/run`, "POST");
    await wait(
      "overlap native active",
      async () => (await latest(owner, overlap.id, first.id))?.providerTurnId,
    );
    const { run: second } = await request(owner, `/api/automations/${overlap.id}/run`, "POST");
    await wait(
      "fresh overlap skipped",
      async () => (await latest(owner, overlap.id, second.id))?.state === "skipped",
    );
    await completed(owner, overlap.id, first.id);
    assert.equal((await request(owner, `/api/automations/${overlap.id}`)).automation.starts, 1);
    scenarios.push({
      scenario: "real-fresh-overlap",
      provider: acceptanceProvider,
      dispatched: first.id,
      skipped: second.id,
    });
    await request(
      owner,
      `/api/sessions/${(await latest(owner, overlap.id, first.id))!.sessionId}/stop`,
      "POST",
    );

    const seed = await create(owner, input),
      seedRun = await run(owner, seed);
    const heartbeat = await create(owner, {
      ...input,
      name: "Anchored real heartbeat",
      target: { kind: "heartbeat", sessionId: seedRun.sessionId! },
      schedule: { kind: "interval", everyMs: 60_000 },
      maxStarts: 2,
      enabled: true,
    });
    const originalNext = heartbeat.nextRunAt;
    await request(owner, `/api/automations/${heartbeat.id}/pause`, "POST");
    await request(owner, `/api/automations/${heartbeat.id}/resume`, "POST");
    assert.equal(
      (await request(owner, `/api/automations/${heartbeat.id}`)).automation.nextRunAt,
      originalNext,
    );
    const scheduled = await wait(
      "two actual anchored heartbeat occurrences",
      async () => {
        const history = (await request(owner, `/api/automations/${heartbeat.id}/runs`))
          .runs as AutomationRun[];
        return history.filter((r) => r.state === "completed").length === 2 ? history : undefined;
      },
      170_000,
    );
    assert.equal(Date.parse(scheduled[0]!.dueAt) - Date.parse(scheduled[1]!.dueAt), 60_000);
    assert.equal(
      (await session(owner, seedRun.sessionId!)).adapterSessionId,
      (await request(owner, `/api/automations/${heartbeat.id}`)).automation.target.nativeSessionId,
    );
    const expired = await create(owner, {
      ...input,
      target: heartbeat.target,
      expiresAt: new Date(Date.now() + 3000).toISOString(),
      enabled: true,
    });
    await wait(
      "real expiry",
      async () =>
        (await request(owner, `/api/automations/${expired.id}`)).automation.status === "completed",
    );
    assert.equal((await request(owner, `/api/automations/${expired.id}/runs`)).runs.length, 0);
    scenarios.push({
      scenario: "real-anchored-heartbeats-pause-resume-limit-expiry",
      provider: acceptanceProvider,
      dueTimes: scheduled.map((r) => r.dueAt),
      turnIds: scheduled.map((r) => r.providerTurnId),
      nativeIdentityPreserved: true,
    });
    await request(owner, `/api/sessions/${seedRun.sessionId}/stop`, "POST");
    console.log(
      `PASS ${acceptanceProvider}: real offline catchup, once completion, limits, overlap, anchored scheduling, pause/resume and expiry.`,
    );
  }
  if (["all", "prechecks"].includes(phase)) {
    for (const [command, expected] of [
      ["printf 'skip-output'; exit 1", "skipped"],
      ["printf 'failure-output' >&2; exit 3", "failed"],
      ["sleep 20", "failed"],
    ] as const) {
      const a = await create(owner, { ...input, precheck: { command, timeoutSeconds: 1 } });
      const { run } = await request<{ run: AutomationRun }>(
        owner,
        `/api/automations/${a.id}/run`,
        "POST",
      );
      const result = await wait("precheck outcome", async () => {
        const r = await latest(owner, a.id, run.id);
        return r?.state === expected ? r : undefined;
      });
      assert.equal(result.sessionId, undefined);
      assert.equal((await request(owner, `/api/automations/${a.id}`)).automation.starts, 0);
      scenarios.push({
        scenario: "real-precheck",
        command,
        state: result.state,
        precheck: result.precheck,
      });
    }
    const a = await create(owner, {
      ...input,
      precheck: { command: "printf 'entered\n' >> interrupted-precheck.txt; sleep 60" },
    });
    const { run } = await request<{ run: AutomationRun }>(
      owner,
      `/api/automations/${a.id}/run`,
      "POST",
    );
    await wait(
      "precheck started",
      async () =>
        (await latest(owner, a.id, run.id))?.state === "prechecking" &&
        existsSync(join(workspace, "interrupted-precheck.txt")),
    );
    await stop(owner, true);
    await start(owner);
    const interrupted = await wait("interrupted precheck recovery", async () => {
      const r = await latest(owner, a.id, run.id);
      return r?.state === "failed" ? r : undefined;
    });
    assert.equal(readFileSync(join(workspace, "interrupted-precheck.txt"), "utf8"), "entered\n");
    scenarios.push({
      scenario: "daemon-killed-during-precheck",
      state: interrupted.state,
      repeated: false,
    });
    rmSync(join(workspace, "interrupted-precheck.txt"));
    console.log("PASS real prechecks: skip, failure, timeout, interrupted daemon without repeat.");
  }
  if (["all", "worktrees"].includes(phase)) {
    for (const [label, prompt, expected] of [
      ["unchanged", input.prompt, "cleaned"],
      [
        "modified",
        "Create changed.txt containing acceptance. Do not commit. Report result using automation_report.",
        "retained",
      ],
      [
        "committed",
        "Create committed.txt containing acceptance and commit it with git -c commit.gpgsign=false -c user.name=Acceptance -c user.email=acceptance@example.test commit. Report result using automation_report.",
        "retained",
      ],
    ] as const) {
      const a = await create(owner, {
        ...input,
        name: `Worktree ${label}`,
        prompt,
        target: {
          ...(input.target as Extract<AutomationInput["target"], { kind: "job" }>),
          workspace: "worktree",
          baseRef: "refs/heads/main",
        },
        precheck: { command: "test -f README.md; printf 'source precheck passed'" },
      });
      const result = await run(owner, a);
      const settled = await wait("worktree disposition", async () => {
        const r = await latest(owner, a.id, result.id);
        return r?.cleanup?.state === expected ? r : undefined;
      });
      assert.equal(settled.startingCommit, baseCommit);
      const snapshot = await request(owner, "/api/snapshot?scope=local");
      const runSession = snapshot.sessions.find((s: SessionRecord) => s.id === settled.sessionId);
      assert.ok(runSession, "Conversation history survives cleanup.");
      const runContext = snapshot.contexts.find(
        (c: { id: string }) => c.id === runSession.contextId,
      );
      assert.equal(
        existsSync(runContext?.path ?? "/path-that-does-not-exist"),
        expected === "retained",
      );
      scenarios.push({
        scenario: `worktree-${label}`,
        provider: acceptanceProvider,
        runId: settled.id,
        nativeTurnId: settled.providerTurnId,
        startingCommit: settled.startingCommit,
        cleanup: settled.cleanup,
        historyRetained: true,
      });
      if (expected === "retained")
        await request(owner, `/api/sessions/${settled.sessionId}/stop`, "POST");
      console.log(`PASS real ${acceptanceProvider} worktree ${label}: ${expected}.`);
    }
    for (const label of ["failed", "continued"] as const) {
      const a = await create(owner, {
        ...input,
        name: `Worktree ${label}`,
        prompt:
          "First execute sleep 12 using your shell tool. Then reply OK without modifying files. Report no_change using automation_report.",
        target: {
          ...(input.target as Extract<AutomationInput["target"], { kind: "job" }>),
          workspace: "worktree",
        },
      });
      const { run: pending } = await request<{ run: AutomationRun }>(
        owner,
        `/api/automations/${a.id}/run`,
        "POST",
      );
      const active = await wait("worktree native turn active", async () => {
        const r = await latest(owner, a.id, pending.id);
        return r?.providerTurnId ? r : undefined;
      });
      if (label === "failed") {
        await request(owner, `/api/sessions/${active.sessionId}/stop`, "POST");
        await wait(
          "stopped automation",
          async () => (await latest(owner, a.id, active.id))?.state === "failed",
        );
      } else {
        await request(owner, `/api/sessions/${active.sessionId}/conversation/turns`, "POST", {
          id: "human_continuation_acceptance",
          input: {
            text: "This conversation has been claimed for further work. Reply CONTINUED_OK.",
          },
        });
        const result = await completed(owner, a.id, active.id);
        assert.equal(result.cleanup?.state, "retained");
        await wait("human continuation completed", async () => {
          const state = await request(owner, `/api/sessions/${active.sessionId}/conversation`);
          return (
            !state.activeTurnId &&
            state.submissions.some(
              (s: { id: string; state: string }) =>
                s.id === "human_continuation_acceptance" && s.state === "sent",
            )
          );
        });
      }
      const snapshot = await request(owner, "/api/snapshot?scope=local");
      const runSession = snapshot.sessions.find((s: SessionRecord) => s.id === active.sessionId);
      assert.ok(
        existsSync(
          snapshot.contexts.find((c: { id: string }) => c.id === runSession.contextId).path,
        ),
      );
      scenarios.push({
        scenario: `worktree-${label}`,
        provider: acceptanceProvider,
        runId: active.id,
        nativeTurnId: active.providerTurnId,
        retained: true,
      });
      if (label === "continued")
        await request(owner, `/api/sessions/${active.sessionId}/stop`, "POST");
      console.log(`PASS real ${acceptanceProvider} worktree ${label}: retained.`);
    }
  }
  if (["all", "authoring"].includes(phase)) {
    const file = join(root, "definition.json");
    writeFileSync(file, JSON.stringify({ ...input, precheck: { command: "exit 1" } }));
    const { automation } = cli(owner, "create", "--file", file);
    assert.ok(
      cli(owner, "list").automations.some((a: AutomationDefinition) => a.id === automation.id),
    );
    writeFileSync(
      file,
      JSON.stringify({ ...input, name: "Edited from CLI", precheck: { command: "exit 1" } }),
    );
    const edited = cli(owner, "edit", automation.id, "--file", file, "--revision", "1").automation;
    assert.equal(edited.revision, 2);
    cli(owner, "resume", automation.id);
    cli(owner, "pause", automation.id);
    const manual = cli(owner, "run", automation.id).run;
    await wait(
      "CLI precheck skip",
      async () => (await latest(owner, automation.id, manual.id))?.state === "skipped",
    );
    assert.equal(cli(owner, "get", automation.id).automation.nextRunAt, automation.nextRunAt);
    assert.equal(cli(owner, "history", automation.id).runs[0].id, manual.id);
    cli(owner, "complete", automation.id);
    cli(owner, "delete", automation.id);
    scenarios.push({
      scenario: "compiled-cli-authoring",
      createEditControlHistory: true,
      manualPreservesSchedule: true,
    });
    const a = await create(owner, {
      ...input,
      name: "Scoped authoring acceptance",
      prompt: `Use automation_list to find your executing session ID. Use automation_create to create a PAUSED heartbeat of your OWN session named Agent-authored acceptance, with prompt 'Report no_change', interval everyMs 3600000 and enabled false. Use automation_get to inspect it. Use automation_update with its expectedRevision and the same request, changing its prompt to 'Updated by the actual agent'. Use automation_control to resume it, pause it, then complete it. Finally report no_change for your current run with complete true. Do not modify files. Do all these steps using the automation tools.`,
    });
    const result = await run(owner, a);
    const definitions = (await request(owner, "/api/automations"))
      .automations as AutomationDefinition[];
    const authored = definitions.find(
      (d) => d.name === "Agent-authored acceptance" && d.createdBySessionId === result.sessionId,
    );
    assert.equal(authored?.status, "completed");
    assert.equal(authored?.revision, 2);
    assert.equal(authored?.prompt, "Updated by the actual agent");
    assert.equal((await request(owner, `/api/automations/${a.id}`)).automation.status, "completed");
    scenarios.push({
      scenario: "actual-agent-tool-authoring",
      provider: acceptanceProvider,
      sessionId: result.sessionId,
      nativeTurnId: result.providerTurnId,
      authoredAutomationId: authored?.id,
      controlsAndReport: true,
    });
    await request(owner, `/api/sessions/${result.sessionId}/stop`, "POST");
    console.log(`PASS compiled CLI and actual ${acceptanceProvider} scoped tool authoring.`);
  }
  if (["all", "busy"].includes(phase)) {
    const a = await create(owner, {
      ...input,
      name: `${acceptanceProvider} busy acceptance`,
      prompt: `First use ${acceptanceProvider === "claude-sdk" ? "AskUserQuestion" : "request_user_input"} to ask whether to continue, with options Continue and Stop. Wait for the answer. Then use your shell tool to run exactly: printf 'approval accepted' > approval-marker.txt . Request permission if the sandbox requires it. Finally report no_change using automation_report.`,
      target: {
        kind: "job",
        contextId: context.id,
        providerInstanceId: acceptanceProvider,
        runtimeAdapter: acceptanceAdapter,
        workspace: "existing",
        launchOptions: { runtimeMode: "approval-required" },
      },
    });
    const { run: pending } = await request<{ run: AutomationRun }>(
      owner,
      `/api/automations/${a.id}/run`,
      "POST",
    );
    const question = await wait(`real ${acceptanceProvider} question`, async () => {
      const r = await latest(owner, a.id, pending.id);
      if (!r?.sessionId) return;
      if (!(await session(owner, r.sessionId))) return;
      const history = await request(owner, `/api/sessions/${r.sessionId}/conversation/history`);
      return history.events
        .map((e: any) => e.event)
        .find((e: any) => e.type === "user_input_request");
    });
    const active = (await latest(owner, a.id, pending.id))!;
    const heartbeat = await create(owner, {
      name: "Busy conversation heartbeat",
      prompt: "Reply HEARTBEAT_AFTER_APPROVAL. Report no_change using automation_report.",
      target: { kind: "heartbeat", sessionId: active.sessionId! },
      schedule: { kind: "interval", everyMs: 60_000 },
      enabled: true,
    });
    for (let n = 0; n < 3; n++) {
      await request(owner, `/api/automations/${heartbeat.id}/run`, "POST");
      await sleep(20);
    }
    await sleep(1500);
    let wakeups = (
      await request<{ runs: AutomationRun[] }>(owner, `/api/automations/${heartbeat.id}/runs`)
    ).runs;
    assert.equal(wakeups.filter((r) => r.state === "queued").length, 1);
    assert.equal(wakeups.filter((r) => r.state === "running").length, 0);
    const answers = Object.fromEntries(question.questions.map((q: any) => [q.id, ["Continue"]]));
    await request(owner, `/api/sessions/${active.sessionId}/conversation/answers`, "POST", {
      requestId: question.requestId,
      answers,
    });
    const db = new Database(join(owner.data, "agent-canvas.sqlite"), { readonly: true });
    const pendingApproval = () =>
      (
        db
          .query("SELECT record_json FROM session_approvals WHERE session_id = ?")
          .all(active.sessionId) as { record_json: string }[]
      )
        .map((row) => JSON.parse(row.record_json))
        .find((a) => a.state === "pending");
    const approval = await wait(`real ${acceptanceProvider} shell approval`, async () =>
      pendingApproval(),
    );
    assert.ok(approval.approvalId && approval.bindingId);
    // Two actual scheduled occurrences must coalesce while the provider is
    // waiting for permission. No clock injection or provider double is used.
    await wait(
      "two scheduled wake-ups held by approval",
      async () => {
        wakeups = (
          await request<{ runs: AutomationRun[] }>(owner, `/api/automations/${heartbeat.id}/runs`)
        ).runs;
        return wakeups.filter((r) => r.source === "schedule").length >= 2;
      },
      150_000,
    );
    assert.equal(wakeups.filter((r) => r.state === "queued").length, 1);
    assert.ok(wakeups.every((r) => r.state === "queued" || r.state === "skipped"));
    await request(owner, `/api/automations/${heartbeat.id}/pause`, "POST");
    assert.equal(
      (
        await request<{ runs: AutomationRun[] }>(owner, `/api/automations/${heartbeat.id}/runs`)
      ).runs.filter((r) => r.state === "queued").length,
      0,
    );
    const { run: manual } = await request<{ run: AutomationRun }>(
      owner,
      `/api/automations/${heartbeat.id}/run`,
      "POST",
    );
    await sleep(1200);
    assert.equal((await latest(owner, heartbeat.id, manual.id))?.state, "queued");
    const allowed = new Set<string>();
    await wait("fresh turn and paused manual heartbeat finish after permission", async () => {
      const approval = pendingApproval();
      if (approval && !allowed.has(approval.approvalId)) {
        allowed.add(approval.approvalId);
        await request(owner, `/api/sessions/${active.sessionId}/approvals`, "POST", {
          requestId: approval.requestId,
          approvalId: approval.approvalId,
          bindingId: approval.bindingId,
          actionId: `accept_${approval.approvalId}`,
          decision: "allow",
          choiceId: approval.choices?.find(
            (choice: any) => choice.decision === "allow" && choice.scope !== "session",
          )?.id,
        });
      }
      const r = await latest(owner, heartbeat.id, manual.id);
      if (r?.state === "failed") throw new Error(r.reason);
      return r?.state === "completed" ? r : undefined;
    });
    assert.equal((await latest(owner, a.id, active.id))?.state, "completed");
    assert.equal(readFileSync(join(workspace, "approval-marker.txt"), "utf8"), "approval accepted");
    const count = db
      .query(
        "SELECT COUNT(*) AS count FROM conversation_items WHERE session_id = ? AND json_extract(event_json, '$.type') = 'turn_started' AND json_extract(event_json, '$.parentThreadId') IS NULL",
      )
      .get(active.sessionId) as { count: number };
    assert.equal(count.count, 2);
    db.close();
    scenarios.push({
      scenario: "busy-question-and-approval",
      provider: acceptanceProvider,
      sessionId: active.sessionId,
      nativeSessionId: (await session(owner, active.sessionId!)).adapterSessionId,
      scheduledOccurrences: wakeups.filter((r) => r.source === "schedule").length,
      pendingWakeups: 1,
      pauseCancelledPending: true,
      pausedManualWaitedForApproval: true,
      nativeTurns: count.count,
    });
    await request(owner, `/api/sessions/${active.sessionId}/stop`, "POST");
    rmSync(join(workspace, "approval-marker.txt"));
    console.log(
      `PASS real ${acceptanceProvider} question/approval: coalescing, pause, manual admission and two native turns.`,
    );
  }
  if (["all", "busy", "uncertain"].includes(phase)) {
    const fresh = await create(owner, input);
    const freshRun = await run(owner, fresh);
    const b = await create(owner, {
      ...input,
      name: "Uncertain acknowledgement acceptance",
      target: { kind: "heartbeat", sessionId: freshRun.sessionId! },
    });
    const sent = await run(owner, b);
    const nativeId = (await session(owner, freshRun.sessionId!)).adapterSessionId;
    await stop(owner);
    const state = new Database(join(owner.data, "agent-canvas.sqlite"));
    // Simulate loss of a durable send acknowledgement after a real native turn.
    // This is fault injection at the actual adapter receipt boundary.
    state
      .query(
        "UPDATE conversation_submissions SET record_json = json_remove(json_set(record_json, '$.state', 'dispatching'), '$.providerTurnId') WHERE session_id = ? AND submission_id = ?",
      )
      .run(sent.sessionId, sent.submissionId);
    state
      .query(
        "UPDATE automation_runs SET state = 'dispatching', run_json = json_remove(json_set(run_json, '$.state', 'dispatching'), '$.providerTurnId', '$.completedAt') WHERE id = ?",
      )
      .run(sent.id);
    state.close();
    await start(owner);
    const unknown = await wait("uncertain delivery review", async () => {
      const r = await latest(owner, b.id, sent.id);
      return r?.state === "needs_attention" ? r : undefined;
    });
    await sleep(1500);
    assert.equal((await request(owner, `/api/automations/${b.id}`)).automation.status, "paused");
    assert.equal((await session(owner, sent.sessionId!)).adapterSessionId, nativeId);
    const history = await request(owner, `/api/sessions/${sent.sessionId}/conversation/history`);
    assert.equal(
      history.events.filter((e: any) => e.event.type === "turn_started" && !e.event.parentThreadId)
        .length,
      2,
    );
    scenarios.push({
      scenario: "uncertain-send-restart",
      provider: acceptanceProvider,
      faultInjection: "lost durable send acknowledgement after a real provider turn",
      runId: unknown.id,
      state: unknown.state,
      automationPaused: true,
      duplicatePrompts: 0,
      nativeIdentityPreserved: true,
    });
    console.log(
      `PASS real ${acceptanceProvider} acknowledgement fault: restart pauses for review without duplicate prompts.`,
    );
  }
  if (["all", "restart"].includes(phase)) {
    for (const [instanceId, runtimeAdapter] of [
      ["codex-app-server", "codex-cli"],
      ["claude-sdk", "claude-code"],
    ] as const) {
      const a = await create(owner, {
        ...input,
        name: `Interrupted ${instanceId} fresh job`,
        prompt:
          "Use your shell tool to execute sleep 20. Then reply AFTER_RESTART. Do not modify files. Report no_change using automation_report.",
        target: {
          ...(input.target as Extract<AutomationInput["target"], { kind: "job" }>),
          providerInstanceId: instanceId,
          runtimeAdapter,
        },
      });
      const { run: pending } = await request<{ run: AutomationRun }>(
        owner,
        `/api/automations/${a.id}/run`,
        "POST",
      );
      const active = await wait("fresh native tool active before daemon interruption", async () => {
        const r = await latest(owner, a.id, pending.id);
        if (!r?.providerTurnId || !r.sessionId) return;
        const history = await request(owner, `/api/sessions/${r.sessionId}/conversation/history`);
        const executing = history.events.some(
          (e: any) => e.event.type === "tool_call" && /sleep 20/u.test(JSON.stringify(e.event)),
        );
        if (!executing && ["completed", "failed", "needs_attention"].includes(r.state))
          throw new Error(
            "The actual provider did not execute the requested interruption command.",
          );
        return executing ? r : undefined;
      });
      const nativeId = (await session(owner, active.sessionId!)).adapterSessionId;
      await stop(owner, true);
      await start(owner);
      const recovered = await wait(
        "fresh run interrupted recovery outcome",
        async () => {
          const r = await latest(owner, a.id, active.id);
          return r && ["completed", "failed", "needs_attention"].includes(r.state) ? r : undefined;
        },
        60_000,
      );
      assert.equal(recovered.sessionId, active.sessionId);
      assert.equal(recovered.launchId, active.launchId);
      assert.equal((await session(owner, active.sessionId!)).adapterSessionId, nativeId);
      const history = await request(
        owner,
        `/api/sessions/${active.sessionId}/conversation/history`,
      );
      assert.equal(
        history.events.filter(
          (e: any) => e.event.type === "turn_started" && !e.event.parentThreadId,
        ).length,
        1,
      );
      scenarios.push({
        scenario: "fresh-job-interrupted-restart",
        provider: instanceId,
        runId: recovered.id,
        launchId: recovered.launchId,
        sessionId: recovered.sessionId,
        nativeSessionId: nativeId,
        nativeTurnId: recovered.providerTurnId,
        state: recovered.state,
        duplicatePrompts: 0,
      });
      await request(owner, `/api/sessions/${active.sessionId}/stop`, "POST");
      console.log(
        `PASS ${instanceId} interrupted fresh job: ${recovered.state}, original launch and conversation, no duplicate prompt.`,
      );
    }
  }
  if (["all", "remote"].includes(phase)) {
    const remote = await createDaemon("remote");
    const remoteContext = await setup(remote);
    const token = await request(remote, "/api/pairing/token", "POST");
    const paired = await request(owner, "/api/hosts", "POST", {
      address: remote.url,
      user: "acceptance",
      auth: { kind: "key", keyPathOrValue: "unused-for-token-pairing" },
      pairingToken: token.token,
      trust: {
        approvedRoots: [process.env.AGENT_CANVAS_AUTOMATION_REMOTE_ROOT ?? root],
        allowedRuntimeAdapters: ["claude-code", "codex-cli"],
        terminalPermission: true,
        readOnly: false,
        allowedSourceSensitivities: ["public", "internal"],
      },
    });
    const remoteHostId = paired.host.id;
    const { automation } = await request<{ automation: AutomationDefinition }>(
      owner,
      `/api/automations?hostId=${encodeURIComponent(remoteHostId)}`,
      "POST",
      {
        ...input,
        name: "Remote scheduled acceptance",
        target: { ...input.target, contextId: remoteContext.id },
        schedule: { kind: "once", at: new Date(Date.now() + 8000).toISOString() },
        enabled: true,
      },
    );
    assert.equal(automation.hostId, remoteHostId);
    assert.ok(
      cli(owner, "list", "--host", remoteHostId).automations.some(
        (a: AutomationDefinition) => a.id === automation.id,
      ),
    );
    await stop(owner);
    const scheduled = await wait("remote scheduled job with managing daemon offline", async () => {
      const runs = (
        await request<{ runs: AutomationRun[] }>(remote, `/api/automations/${automation.id}/runs`)
      ).runs;
      if (runs[0]?.state === "failed") throw new Error(runs[0].reason);
      return runs[0]?.state === "completed" ? runs[0] : undefined;
    });
    assert.equal(scheduled.source, "schedule");
    assert.equal(scheduled.result?.outcome, "no_change");
    await start(owner);
    assert.ok(
      (await request(owner, "/api/automations")).automations.some(
        (a: AutomationDefinition) => a.id === automation.id,
      ),
    );
    const history = await request<{ runs: AutomationRun[] }>(
      owner,
      `/api/automations/${automation.id}/runs?hostId=${encodeURIComponent(remoteHostId)}`,
    );
    assert.equal(history.runs[0]?.id, scheduled.id);
    scenarios.push({
      scenario: "connected-remote-scheduler",
      provider: acceptanceProvider,
      hostId: remoteHostId,
      runId: scheduled.id,
      nativeTurnId: scheduled.providerTurnId,
      managingDaemonOffline: true,
      uiClosed: true,
      signedApiAndCli: true,
      physicalMachine:
        process.env.AGENT_CANVAS_AUTOMATION_REMOTE_MACHINE ?? "two daemons on one Mac",
    });
    console.log(
      "PASS remote scheduler: signed authoring, CLI/history parity, UI and managing daemon closed.",
    );
  }
  const path = join(
    repoRoot,
    `docs/acceptance/simple-automations-operations-${phase}${acceptanceProvider === "claude-sdk" ? "-claude" : ""}-2026-10-03.json`,
  );
  writeFileSync(
    path,
    `${JSON.stringify({ completedAt: new Date().toISOString(), scenarios }, null, 2)}\n`,
  );
  console.log(`Acceptance evidence: ${path}`);
} finally {
  await Promise.allSettled(daemons.map((d) => stop(d)));
  if (!process.env.AGENT_CANVAS_KEEP_AUTOMATION_ACCEPTANCE)
    rmSync(root, { recursive: true, force: true });
  else console.log(`Retained acceptance workspace: ${root}`);
}
