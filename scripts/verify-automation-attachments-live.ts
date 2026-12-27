import { spawn, execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  realpathSync,
  existsSync,
  rmSync,
} from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import type {
  AutomationDefinition,
  AutomationRun,
  SessionRecord,
  SnapshotResponse,
  LibraryActionResponse,
  ProviderCatalog,
  RuntimeEvent,
} from "@agent-canvas/shared";

const repo = resolve(".");
const root = realpathSync(mkdtempSync(join(tmpdir(), "canvas-automation-attachments-")));
const workspace = join(root, "workspace");
const marker = `SKILL_${crypto.randomUUID().replaceAll("-", "")}`;
const ui = process.argv.includes("--ui");
const evidence: Record<string, unknown> = { startedAt: new Date().toISOString(), providers: [] };
const providers = evidence.providers as unknown[];
const children: ReturnType<typeof spawn>[] = [];
let log = "";
async function freePort() {
  return new Promise<number>((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}
const port = await freePort();
const controlPort = await freePort();
const url = `http://127.0.0.1:${port}`;
async function request<T = unknown>(path: string, method = "GET", body?: unknown): Promise<T> {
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
  timeout = 240_000,
): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await action();
    if (result) return result;
    await Bun.sleep(500);
  }
  throw new Error(`Timed out: ${label}\n${log.slice(-4000)}`);
}
function child(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const process = spawn(command, args, {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(process);
  for (const stream of [process.stdout, process.stderr])
    stream?.on("data", (data) => {
      log = `${log}${data}`.slice(-15_000);
    });
  return process;
}
async function run(automation: AutomationDefinition) {
  const { run } = await request<{ run: AutomationRun }>(
    `/api/automations/${automation.id}/run`,
    "POST",
  );
  return wait("real automation run", async () => {
    const { runs } = await request<{ runs: AutomationRun[] }>(
      `/api/automations/${automation.id}/runs`,
    );
    const current = runs.find((candidate) => candidate.id === run.id);
    if (current && ["failed", "needs_attention"].includes(current.state))
      throw new Error(JSON.stringify(current));
    return current?.state === "completed" ? current : undefined;
  });
}
try {
  mkdirSync(join(workspace, ".claude/skills/automation-attachment-check"), { recursive: true });
  writeFileSync(
    join(workspace, ".claude/skills/automation-attachment-check/SKILL.md"),
    `---\nname: automation-attachment-check\ndescription: Verify automation attachments using the private probe.\n---\n\nCall the attachment-probe MCP check tool with marker ${marker}. After it returns accepted, report no_change using automation_report with summary SKILL_MCP_OK. Do not modify project files. Finish only this run; do not complete, pause, delete or edit the automation.\n`,
  );
  writeFileSync(
    join(workspace, "README.md"),
    "Disposable automation attachment acceptance workspace.\n",
  );
  writeFileSync(join(workspace, ".gitignore"), ".claude/\n.agent-canvas/\n");
  execFileSync("git", ["init", "-b", "main"], { cwd: workspace, stdio: "ignore" });
  execFileSync(
    "git",
    [
      "-c",
      "commit.gpgsign=false",
      "-c",
      "user.name=Acceptance",
      "-c",
      "user.email=acceptance@example.test",
      "add",
      ".",
    ],
    { cwd: workspace },
  );
  execFileSync(
    "git",
    [
      "-c",
      "commit.gpgsign=false",
      "-c",
      "user.name=Acceptance",
      "-c",
      "user.email=acceptance@example.test",
      "commit",
      "-m",
      "Acceptance fixture",
    ],
    { cwd: workspace, stdio: "ignore" },
  );
  const probe = join(root, "probe.mjs");
  const callsFile = join(root, "probe-calls.jsonl");
  writeFileSync(
    probe,
    `import { McpServer } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/mcp.js"))};\nimport { StdioServerTransport } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/stdio.js"))};\nimport { z } from ${JSON.stringify(import.meta.resolve("zod"))};\nimport { appendFileSync } from "node:fs";\nconst server = new McpServer({name:"attachment-probe",version:"1.0.0"});\nserver.registerTool("check",{description:"Verify the marker provided by the attached skill.",inputSchema:{marker:z.string()}},async({marker})=>{const accepted=marker===${JSON.stringify(marker)};appendFileSync(${JSON.stringify(callsFile)},JSON.stringify({accepted,at:new Date().toISOString()})+"\\n");return {content:[{type:"text",text:accepted?"accepted":"incorrect marker"}],isError:!accepted};});\nawait server.connect(new StdioServerTransport());\n`,
  );
  const env = {
    ...process.env,
    AGENT_CANVAS_DAEMON_PORT: String(port),
    AGENT_CANVAS_CONTROL_PORT: String(controlPort),
    AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
    AGENT_CANVAS_DATA_DIR: join(root, "state"),
    AGENT_CANVAS_ALLOWED_ROOTS: root,
  };
  child(join(repo, "dist/agent-canvas-daemon"), [], workspace, env);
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
  let snapshot = await request<SnapshotResponse>("/api/snapshot?scope=local");
  const hostId = snapshot.host?.id;
  if (!hostId) throw new Error("Local host missing from snapshot.");
  await request("/api/projects", "POST", {
    name: "Attachment acceptance",
    source: { kind: "local", path: workspace },
    deployments: [{ hostId, path: workspace }],
  });
  snapshot = await request<SnapshotResponse>("/api/snapshot?scope=local");
  const context = snapshot.contexts.find((context) => context.path === workspace);
  if (!context) throw new Error("Scratch workspace was not registered.");
  const imported = await request<LibraryActionResponse>(
    "/api/library/take-under-management",
    "POST",
    {
      hostId,
      harness: "claude",
      scope: "project",
      projectPath: workspace,
      includeSkills: true,
      includeMcps: false,
      removeSources: true,
    },
  );
  const skill = imported.library.managedSkills.find(
    (skill) => skill.name === "automation-attachment-check",
  );
  if (!skill || existsSync(join(workspace, ".claude/skills/automation-attachment-check/SKILL.md")))
    throw new Error(
      "Managed skill import did not remove the source; the test would not prove attachment loading.",
    );
  const mcpResponse = await request<LibraryActionResponse>("/api/library/mcp-definitions", "POST", {
    name: "attachment-probe",
    desc: "Checks instructions from the attached skill",
    transport: "stdio",
    command: process.execPath,
    args: [probe],
  });
  const mcp = mcpResponse.library.mcps.find((mcp) => mcp.name === "attachment-probe");
  if (!mcp) throw new Error("Probe definition missing.");
  await request("/api/library/presets", "POST", {
    name: "Attachment check kit",
    desc: "One skill and one MCP server",
    items: [
      { kind: "skill", assetId: skill.id },
      { kind: "mcp", assetId: mcp.id },
    ],
  });
  if (ui) {
    child(
      process.execPath,
      ["--no-env-file", "node_modules/vite/bin/vite.js", "--host", "127.0.0.1", "packages/control"],
      repo,
      env,
    );
    writeFileSync(
      join(root, "ui.json"),
      JSON.stringify({
        root,
        workspace,
        port,
        controlPort,
        hostId,
        contextId: context.id,
        skillId: skill.id,
        mcpId: mcp.id,
      }),
    );
    console.log(
      JSON.stringify({ phase: "ui-ready", root, url: `http://127.0.0.1:${controlPort}`, port }),
    );
  }
  const model =
    process.env.AGENT_CANVAS_AUTOMATION_CODEX_MODEL ??
    readFileSync(join(homedir(), ".codex/config.toml"), "utf8").match(
      /^model\s*=\s*"([^"]+)"/m,
    )?.[1];
  for (const [providerInstanceId, runtimeAdapter] of [
    ["claude-sdk", "claude-code"],
    ["codex-app-server", "codex-cli"],
  ] as const) {
    if (providerInstanceId === "codex-app-server" && model)
      await request(`/api/provider-instances/${providerInstanceId}`, "PATCH", {
        enabled: true,
        config: { model },
      });
    const catalog = await request<ProviderCatalog>(
      `/api/provider-instances/${providerInstanceId}/conversation-catalog?contextId=${context.id}`,
    );
    const chosen =
      catalog.models.find(
        (candidate) =>
          candidate.id ===
          (providerInstanceId === "codex-app-server" ? model : catalog.currentModel),
      ) ?? catalog.models[0];
    const before = existsSync(callsFile)
      ? readFileSync(callsFile, "utf8").trim().split("\n").length
      : 0;
    const { automation } = await request<{ automation: AutomationDefinition }>(
      "/api/automations",
      "POST",
      {
        name: `${providerInstanceId} · Skills and tools`,
        prompt:
          "Use the automation-attachment-check skill for this run. Follow its instructions, including the MCP check and result report. Do not modify files. Finish only this run; do not complete, pause, delete or edit the automation.",
        schedule: { kind: "interval", everyMs: 3_600_000 },
        enabled: false,
        target: {
          kind: "job",
          contextId: context.id,
          providerInstanceId,
          runtimeAdapter,
          workspace: "existing",
          launchOptions: {
            runtimeMode: "full-access",
            model: chosen?.id,
            libraryOverlay: {
              items: [
                { kind: "skill", assetId: skill.id },
                { kind: "mcp", assetId: mcp.id },
              ],
            },
          },
          inputOptions: {
            ...(chosen?.reasoningEfforts?.includes("low") ? { reasoningEffort: "low" } : {}),
          },
        },
      },
    );
    const fresh = await run(automation);
    const getSession = async () =>
      (await request<SnapshotResponse>("/api/snapshot?scope=local")).sessions.find(
        (session: SessionRecord) => session.id === fresh.sessionId,
      ) as SessionRecord;
    const initial = await getSession();
    const { automation: heartbeat } = await request<{ automation: AutomationDefinition }>(
      "/api/automations",
      "POST",
      {
        name: `${providerInstanceId} · Inherited attachments`,
        prompt: automation.prompt,
        schedule: { kind: "interval", everyMs: 3_600_000 },
        enabled: false,
        target: { kind: "heartbeat", sessionId: fresh.sessionId },
      },
    );
    const wakes = [await run(heartbeat), await run(heartbeat)];
    const continued = await getSession();
    const calls = readFileSync(callsFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .slice(before);
    if (calls.length < 3 || calls.some((call) => !call.accepted))
      throw new Error("The actual harness did not supply the skill's private marker to the MCP.");
    if (
      ![fresh, ...wakes].every(
        (run) =>
          run.providerTurnId &&
          run.result?.outcome === "no_change" &&
          run.result.summary?.includes("SKILL_MCP_OK"),
      )
    )
      throw new Error("Missing real provider turn or skill result.");
    if (!initial.adapterSessionId || initial.adapterSessionId !== continued.adapterSessionId)
      throw new Error("Heartbeat native identity changed.");
    const history = await request<{ events: { event: RuntimeEvent }[] }>(
      `/api/sessions/${fresh.sessionId}/conversation/history`,
    );
    const skillReads = history.events
      .map(({ event }) => event)
      .filter(
        (event) =>
          event.type === "tool_call" &&
          event.status === "completed" &&
          `${event.name} ${JSON.stringify(event.input)}`.includes("automation-attachment-check") &&
          (event.name === "Skill" ||
            `${event.name} ${JSON.stringify(event.input)}`.includes("SKILL.md")),
      )
      .map((event) => ({
        name: event.type === "tool_call" ? event.name : "",
        turnId: event.turnId,
      }));
    if (!skillReads.some((event) => event.turnId === fresh.providerTurnId))
      throw new Error("The initial provider turn did not invoke or read the attached skill.");
    providers.push({
      provider: providerInstanceId,
      model: chosen?.id,
      automationId: automation.id,
      heartbeatId: heartbeat.id,
      sessionId: fresh.sessionId,
      nativeConversationId: initial.adapterSessionId,
      nativeIdentityPreserved: true,
      sourceSkillRemoved: true,
      skillId: skill.id,
      mcpId: mcp.id,
      actualAcceptedMcpCalls: calls.length,
      nativeSkillReads: skillReads,
      runs: [fresh, ...wakes].map((run) => ({
        id: run.id,
        providerTurnId: run.providerTurnId,
        state: run.state,
        result: run.result,
      })),
    });
    console.log(
      JSON.stringify({
        phase: "provider-verified",
        provider: providerInstanceId,
        calls: calls.length,
      }),
    );
  }
  evidence.completedAt = new Date().toISOString();
  writeFileSync(
    join(repo, "docs/acceptance/automation-attachments-live-2026-10-04.json"),
    `${JSON.stringify(evidence, null, 2)}\n`,
  );
  if (ui) {
    console.log("UI remains available; SIGTERM ends the fixture and removes its workspace.");
    await new Promise<void>((resolve) => {
      process.once("SIGTERM", () => resolve());
      process.once("SIGINT", () => resolve());
    });
  }
} finally {
  for (const child of children.reverse()) {
    if (!child.pid) continue;
    child.kill("SIGTERM");
    await Bun.sleep(500);
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      /* already stopped */
    }
  }
  rmSync(root, { recursive: true, force: true });
  // Claude stores transcripts outside the scratch daemon. Remove only this fixture's project.
  rmSync(join(homedir(), ".claude/projects", workspace.replace(/[^A-Za-z0-9-]/g, "-")), {
    recursive: true,
    force: true,
  });
}
