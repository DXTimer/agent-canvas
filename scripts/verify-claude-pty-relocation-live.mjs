import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { importSessionToStore } from "@anthropic-ai/claude-agent-sdk";
import {
  PortableClaudeSessionStore,
  claudeConfigDirectory,
  claudeProjectKey,
  materializeClaudePtySession,
} from "../packages/daemon/src/sessions/claude-relocation-session-store.ts";

const acceptanceRoot = resolve("data/agent-canvas/claude-pty-relocation-live");
await mkdir(acceptanceRoot, { recursive: true });
const root = await mkdtemp(join(acceptanceRoot, "run-"));
const sourceCwd = join(root, "source-worktree");
const targetCwd = join(root, "target-worktree");
const claudeConfig = claudeConfigDirectory();
const sessionId = randomUUID();
const nonce = `PTY-${randomUUID().slice(0, 8)}`;
const claudePath = Bun.which("claude");
if (!claudePath) throw new Error("Claude Code is unavailable on PATH.");

await Promise.all([mkdir(sourceCwd, { recursive: true }), mkdir(targetCwd, { recursive: true })]);
let sourceTranscript;
let targetTranscript;
try {
  const source = await runPty({
    cwd: sourceCwd,
    args: [
      "--session-id",
      sessionId,
      "--exit-on-token",
      "SOURCE_CHECKPOINT_READY",
      "--prompt",
      `Remember the relocation nonce ${nonce}. Reply with the words SOURCE CHECKPOINT READY joined by underscores. Do not use tools.`,
    ],
  });
  assertIncludes(source, "SOURCE_CHECKPOINT_READY", "source PTY response");

  sourceTranscript = join(
    claudeConfig,
    "projects",
    await claudeProjectKey(sourceCwd),
    `${sessionId}.jsonl`,
  );
  const store = new PortableClaudeSessionStore();
  await importSessionToStore(sessionId, store, { dir: sourceCwd, includeSubagents: true });
  const materialized = await materializeClaudePtySession({
    store,
    sessionId,
    cwd: targetCwd,
  });
  targetTranscript = materialized.transcriptPath;
  const sourceRecords = materialized.recordCount;

  const target = await runPty({
    cwd: targetCwd,
    configDir: claudeConfig,
    args: [
      "--resume",
      sessionId,
      "--exit-on-token",
      `TARGET_RESUMED_${nonce}`,
      "--prompt",
      "Recall the relocation nonce from the previous turn and reply exactly TARGET_RESUMED_<nonce>.",
    ],
  });
  assertIncludes(target, `TARGET_RESUMED_${nonce}`, "resumed target PTY response");
  const targetRecords = (await readFile(materialized.transcriptPath, "utf8"))
    .split(/\r?\n/u)
    .filter(Boolean).length;
  if (targetRecords <= sourceRecords) {
    throw new Error(
      `Resumed PTY did not append transcript records (${sourceRecords} -> ${targetRecords}).`,
    );
  }
  console.log(
    JSON.stringify(
      {
        ok: true,
        harness: "Claude Code PTY",
        claudeVersion: Bun.spawnSync([claudePath, "--version"]).stdout.toString().trim(),
        sessionId,
        nonce,
        sourceCwd,
        targetCwd,
        sourceRecords,
        targetRecords,
      },
      null,
      2,
    ),
  );
} finally {
  if (sourceTranscript) await rm(sourceTranscript, { force: true });
  if (targetTranscript) await rm(targetTranscript, { force: true });
  await rm(root, { recursive: true, force: true });
}

async function runPty({ cwd, args }) {
  const child = Bun.spawn(
    [
      "python3",
      resolve("scripts/claude-pty-driver.py"),
      "--cwd",
      cwd,
      "--claude-path",
      claudePath,
      "--permission-mode",
      "plan",
      "--timeout",
      "120",
      ...args,
    ],
    {
      cwd: resolve("."),
      env: { ...process.env },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`Claude PTY driver failed (${exitCode}): ${stderr}`);
  return stdout;
}

function assertIncludes(value, expected, label) {
  if (!value.includes(expected)) {
    const visible = value
      .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, "")
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, "")
      .slice(-1_000);
    throw new Error(`${label} did not include ${expected}. Terminal tail: ${visible}`);
  }
}
