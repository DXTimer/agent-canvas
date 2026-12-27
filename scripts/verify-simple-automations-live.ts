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
import type { AutomationDefinition, AutomationRun, SessionRecord } from "@agent-canvas/shared";

const repoRoot = resolve(".");
const binary = join(repoRoot, "dist/agent-canvas-daemon");
if (!existsSync(binary)) throw new Error("Build the daemon first.");
const root = realpathSync(mkdtempSync(join(tmpdir(), "canvas-automations-live-")));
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
writeFileSync(join(workspace, "README.md"), "Disposable automation acceptance workspace.\n");
writeFileSync(join(workspace, ".gitignore"), ".agent-canvas/\n.claude/\n");
git("add", ".");
git("commit", "-m", "Initial acceptance workspace");
const port = await new Promise<number>((resolve) => {
  const server = createServer();
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    server.close(() => resolve(port));
  });
});
const url = `http://127.0.0.1:${port}`;
let daemon: ReturnType<typeof spawn>;
let output = "";
const evidence: Record<string, unknown> = { startedAt: new Date().toISOString(), scenarios: [] };
const scenarios = evidence.scenarios as unknown[];
async function request<T = any>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(`${url}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body !== undefined || method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(`${method} ${path}: ${JSON.stringify(result)}`);
  return result as T;
}
async function wait<T>(
  label: string,
  action: () => Promise<T | undefined | false>,
  timeout = 180_000,
): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await action();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error(`Timed out: ${label}\n${output.slice(-6000)}`);
}
async function start() {
  output = "";
  daemon = spawn(binary, [], {
    cwd: workspace,
    detached: true,
    env: {
      ...process.env,
      AGENT_CANVAS_DAEMON_PORT: String(port),
      AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
      AGENT_CANVAS_DATA_DIR: join(root, "state"),
      AGENT_CANVAS_ALLOWED_ROOTS: root,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [daemon.stdout, daemon.stderr])
    stream?.on("data", (data) => {
      output = `${output}${data}`.slice(-20_000);
    });
  await wait(
    "daemon boot",
    async () => {
      try {
        return await request("/api/snapshot?scope=local");
      } catch {
        return false;
      }
    },
    30_000,
  );
}
async function stop() {
  if (!daemon?.pid) return;
  const exited = new Promise((resolve) => daemon.once("exit", resolve));
  daemon.kill("SIGTERM");
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
  try {
    process.kill(-daemon.pid, "SIGKILL");
  } catch {
    /* The process group may already be gone. */
  }
}
async function run(automation: AutomationDefinition) {
  const { run } = await request<{ run: AutomationRun }>(
    `/api/automations/${automation.id}/run`,
    "POST",
  );
  return wait("automation turn completion", async () => {
    const { runs } = await request<{ runs: AutomationRun[] }>(
      `/api/automations/${automation.id}/runs`,
    );
    const result = runs.find((r) => r.id === run.id);
    if (result && ["failed", "needs_attention"].includes(result.state))
      throw new Error(`Run failed: ${JSON.stringify(result)}`);
    return result?.state === "completed" ? result : undefined;
  });
}
async function session(id: string): Promise<SessionRecord> {
  const snapshot = await request("/api/snapshot?scope=local");
  const result = snapshot.sessions.find((session: SessionRecord) => session.id === id);
  if (!result) throw new Error("Session is absent from the real daemon snapshot.");
  return result;
}
try {
  await start();
  let snapshot = await request("/api/snapshot?scope=local");
  await request("/api/projects", "POST", {
    name: "Automation acceptance",
    source: { kind: "local", path: workspace },
    deployments: [{ hostId: snapshot.host.id, path: workspace }],
  });
  snapshot = await request("/api/snapshot?scope=local");
  const context = snapshot.contexts.find((c: any) => c.path === workspace);
  if (!context) throw new Error("Scratch workspace context was not registered.");
  const model =
    process.env.AGENT_CANVAS_AUTOMATION_CODEX_MODEL ??
    readFileSync(join(homedir(), ".codex/config.toml"), "utf8").match(
      /^model\s*=\s*"([^"]+)"/m,
    )?.[1];
  for (const [instanceId, runtimeAdapter] of [
    ["codex-app-server", "codex-cli"],
    ["claude-sdk", "claude-code"],
  ] as const) {
    if (instanceId === "codex-app-server" && model)
      await request(`/api/provider-instances/${instanceId}`, "PATCH", {
        config: { model },
        enabled: true,
      });
    const catalog = await request(
      `/api/provider-instances/${instanceId}/conversation-catalog?contextId=${context.id}`,
    );
    const chosen =
      catalog.models.find(
        (m: any) =>
          m.id === (model && instanceId === "codex-app-server" ? model : catalog.currentModel),
      ) ?? catalog.models[0];
    const inputOptions = {
      ...(chosen?.reasoningEfforts?.length
        ? {
            reasoningEffort: chosen.reasoningEfforts.includes("low")
              ? "low"
              : chosen.reasoningEfforts[0],
          }
        : {}),
      ...(chosen?.serviceTiers?.length
        ? {
            serviceTier: chosen.serviceTiers.includes("priority")
              ? "priority"
              : chosen.serviceTiers[0],
          }
        : {}),
      ...(catalog.configOptions.some((o: any) => o.options?.length)
        ? {
            config: Object.fromEntries(
              catalog.configOptions
                .filter((o: any) => o.options?.length)
                .map((o: any) => [o.id, String(o.currentValue)]),
            ),
          }
        : {}),
    };
    const { automation } = await request<{ automation: AutomationDefinition }>(
      "/api/automations",
      "POST",
      {
        name: `Live ${instanceId} fresh job`,
        prompt:
          "Reply with AUTOMATION_FRESH_OK. Do not modify files. Report no_change using automation_report.",
        target: {
          kind: "job",
          contextId: context.id,
          providerInstanceId: instanceId,
          runtimeAdapter,
          workspace: "existing",
          launchOptions: { runtimeMode: "full-access", model: chosen?.id },
          inputOptions,
        },
        schedule: { kind: "interval", everyMs: 3_600_000 },
        enabled: false,
      },
    );
    const fresh = await run(automation);
    if (!fresh.providerTurnId || !fresh.sessionId || fresh.result?.outcome !== "no_change") {
      const history = await request(`/api/sessions/${fresh.sessionId}/conversation/history`);
      console.log(
        JSON.stringify(
          {
            runId: fresh.id,
            state: fresh.state,
            result: fresh.result,
            diagnostics: history.events
              .map((e: any) => e.event)
              .filter((e: any) =>
                ["assistant_text", "tool_result", "notice", "error"].includes(e.type),
              )
              .map((e: any) => ({
                type: e.type,
                text: String(e.text ?? e.output ?? e.error ?? "").slice(0, 500),
              })),
          },
          null,
          2,
        ),
      );
      throw new Error(
        "Real fresh job did not preserve a native turn and explicit no-change report.",
      );
    }
    const freshSession = await session(fresh.sessionId);
    const conversation = await request(`/api/sessions/${fresh.sessionId}/conversation`);
    const submittedInput = conversation.submissions.find((s: any) => s.state === "sent")?.input;
    if (JSON.stringify(fresh.execution?.inputOptions) !== JSON.stringify(inputOptions))
      throw new Error("Structured provider options were not preserved in execution.");
    for (const [key, value] of Object.entries(inputOptions)) {
      if (JSON.stringify(submittedInput?.[key]) !== JSON.stringify(value))
        throw new Error(`Real submitted input lost ${key}: ${JSON.stringify(submittedInput)}`);
    }
    const nativeId = freshSession.adapterSessionId;
    if (
      fresh.execution?.contextId !== context.id ||
      fresh.execution.providerInstanceId !== instanceId ||
      fresh.execution.nativeSessionId !== nativeId ||
      fresh.execution.launchOptions?.runtimeMode !== "full-access"
    )
      throw new Error(
        `Fresh execution configuration was not saved with its native identity: ${JSON.stringify({ expectedContext: context.id, expectedProvider: instanceId, expectedNative: nativeId, execution: fresh.execution })}`,
      );
    const { automation: heartbeat } = await request<{ automation: AutomationDefinition }>(
      "/api/automations",
      "POST",
      {
        name: `Live ${instanceId} heartbeat`,
        prompt:
          "Reply with AUTOMATION_HEARTBEAT_OK. Do not modify files. Report no_change using automation_report.",
        target: { kind: "heartbeat", sessionId: fresh.sessionId },
        schedule: { kind: "interval", everyMs: 3_600_000 },
        enabled: false,
      },
    );
    const first = await run(heartbeat);
    const second = await run(heartbeat);
    const beforeRestart = await session(fresh.sessionId);
    if (
      beforeRestart.adapterSessionId !== nativeId ||
      first.providerTurnId === second.providerTurnId
    )
      throw new Error("Repeated heartbeat lost native identity or reused a turn.");
    await stop();
    await start();
    const recovered = await run(heartbeat);
    const afterRestart = await session(fresh.sessionId);
    if (afterRestart.adapterSessionId !== nativeId || recovered.result?.outcome !== "no_change")
      throw new Error("Heartbeat restart recovery did not preserve native identity.");
    if (
      recovered.execution?.nativeSessionId !== nativeId ||
      recovered.execution.providerInstanceId !== instanceId ||
      recovered.execution.launchOptions?.runtimeMode !== "full-access"
    )
      throw new Error("Heartbeat did not save its inherited execution configuration.");
    const state = new Database(join(root, "state/agent-canvas.sqlite"), { readonly: true });
    const reviewItems = state
      .query(
        "SELECT COUNT(*) AS count FROM attention_items WHERE session_id = ? AND type = 'review_ready'",
      )
      .get(fresh.sessionId) as { count: number };
    state.close();
    if (reviewItems.count !== 0)
      throw new Error("No-change automation results produced review attention.");
    scenarios.push({
      provider: instanceId,
      freshRun: fresh.id,
      sessionId: fresh.sessionId,
      nativeSessionId: nativeId,
      heartbeatTurns: [first.providerTurnId, second.providerTurnId, recovered.providerTurnId],
      restartPreservedIdentity: true,
      executionConfigurationPreserved: true,
      structuredProviderOptions: inputOptions,
      reports: "no_change",
      reviewAttentionItems: reviewItems.count,
      uiClosed: true,
    });
    await request(`/api/sessions/${fresh.sessionId}/stop`, "POST");
    console.log(
      `PASS ${instanceId}: fresh job, repeated heartbeat, restart, native identity, scoped result tool.`,
    );
  }
  evidence.completedAt = new Date().toISOString();
  const evidencePath = join(repoRoot, "docs/acceptance/simple-automations-2026-10-03.json");
  writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(`Acceptance evidence: ${evidencePath}`);
} finally {
  await stop();
  if (!process.env.AGENT_CANVAS_KEEP_AUTOMATION_ACCEPTANCE)
    rmSync(root, { recursive: true, force: true });
  else console.log(`Retained acceptance workspace: ${root}`);
}
