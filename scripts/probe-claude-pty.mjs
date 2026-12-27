import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync, spawn } from "node:child_process";

const root = resolve("data/agent-canvas/claude-pty-probe");
mkdirSync(root, { recursive: true });

const hookScript = join(root, "hook-logger.mjs");
const settingsPath = join(root, "settings.json");
const terminalLog = join(root, "terminal.log");
const hookLog = join(root, "hook-events.jsonl");
const claudePath = execFileSync("/usr/bin/env", ["sh", "-lc", "command -v claude"], {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "ignore"],
}).trim();

writeFileSync(
  hookScript,
  `
import { appendFileSync } from 'node:fs'
const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
appendFileSync(${JSON.stringify(hookLog)}, JSON.stringify({
  timestamp: new Date().toISOString(),
  input: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
}) + '\\n')
`,
  { mode: 0o755 },
);

writeFileSync(
  settingsPath,
  JSON.stringify(
    {
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: `bun ${hookScript}` }] }],
        UserPromptSubmit: [{ hooks: [{ type: "command", command: `bun ${hookScript}` }] }],
        PreToolUse: [{ hooks: [{ type: "command", command: `bun ${hookScript}` }] }],
        PermissionRequest: [{ hooks: [{ type: "command", command: `bun ${hookScript}` }] }],
        PostToolUse: [{ hooks: [{ type: "command", command: `bun ${hookScript}` }] }],
        SessionEnd: [{ hooks: [{ type: "command", command: `bun ${hookScript}` }] }],
      },
    },
    null,
    2,
  ),
);

writeFileSync(terminalLog, "");
writeFileSync(hookLog, "");

const driverPath = resolve("scripts/claude-pty-driver.py");
const child = spawn(
  "python3",
  [
    driverPath,
    "--cwd",
    root,
    "--claude-path",
    claudePath,
    "--settings",
    settingsPath,
    "--permission-mode",
    "plan",
    "--timeout",
    "60",
    "--exit-on-token",
    "AGENT_CANVAS_PTY_READY",
    "--prompt",
    "Reply with exactly this marker assembled from these four words joined by underscores: AGENT CANVAS PTY READY. Do not use tools.",
  ],
  { cwd: resolve("."), stdio: ["ignore", "pipe", "pipe"] },
);

let terminal = "";
let exited = false;

let driverOutput = "";

const onChunk = (chunk) => {
  driverOutput += chunk.toString("utf8");
  for (const line of driverOutput.split("\n").slice(0, -1)) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (event.type === "output") {
      terminal += event.chunk;
      writeFileSync(terminalLog, terminal);
    }
  }
  driverOutput = driverOutput.slice(driverOutput.lastIndexOf("\n") + 1);
};

child.stdout.on("data", onChunk);
child.stderr.on("data", (chunk) => {
  terminal += chunk.toString("utf8");
  writeFileSync(terminalLog, terminal);
});

child.on("exit", () => {
  exited = true;
});

const deadline = Date.now() + 60000;
while (!exited && Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 500));
}

if (!exited) {
  child.kill("SIGTERM");
}

const hookLines = readFileSync(hookLog, "utf8").trim().split("\n").filter(Boolean);
console.log(
  JSON.stringify(
    {
      ok: terminal.includes("AGENT_CANVAS_PTY_READY"),
      exited,
      root,
      settingsPath,
      terminalLog,
      hookLog,
      hookEvents: hookLines.length,
    },
    null,
    2,
  ),
);
