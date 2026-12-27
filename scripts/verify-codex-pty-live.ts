/** Actual production Codex PTY runner and rmux. Disposable account home/workspace.
 * Verifies generated answers to a first turn and follow-up; Ctrl-C delivery is
 * recorded separately and does not prove native interruption acknowledgement. */
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import type { SessionRecord } from "@agent-canvas/shared";
import {
  attachTerminalBackend,
  type LiveTerminalBackend,
} from "../packages/daemon/src/terminal/backends";
import {
  requireRmuxPath,
  rmuxEndpointForSession,
} from "../packages/daemon/src/terminal/rmux-control-helpers";
import { createCodexPtySessionRunner } from "../packages/daemon/src/sessions/codex-pty-session-runner";
if (!process.argv.includes("--live"))
  throw new Error("Pass --live for real Codex PTY model calls.");
const root = await mkdtemp(join(tmpdir(), "canvas-real-codex-pty-"));
const home = join(root, "home"),
  cwd = join(root, "workspace");
await mkdir(home);
await mkdir(cwd);
await symlink(
  join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"),
  join(home, "auth.json"),
);
await writeFile(
  join(home, "config.toml"),
  `model = "gpt-6-astra"
model_reasoning_effort = "low"
project_doc_max_bytes = 0
developer_instructions = ""
[projects."${cwd}"]
trust_level = "trusted"
`,
  { mode: 0o600 },
);
let term: LiveTerminalBackend | undefined,
  output = "",
  failed = false,
  attachmentLost = false;
const stamp = new Date().toISOString();
const session: SessionRecord = {
  id: crypto.randomUUID(),
  hostId: "live",
  contextId: "ctx",
  runtimeAdapter: "codex-cli",
  status: "created",
  title: "Real PTY acceptance",
  prompt: "Compute nineteen times twenty-three. Reply only with the resulting number.",
  createdAt: stamp,
  updatedAt: stamp,
};
const runner = createCodexPtySessionRunner({
  runtimeDir: join(root, "runtime"),
  hasLiveTerminalSession: () => false,
  emitRuntimeEvent: (_id, event) => {
    if (
      (event.type === "error" && event.fatal) ||
      (event.type === "session_status" && event.status === "failed")
    )
      failed = true;
  },
  registerCodexTerminal: (_session, value) => {
    term = value;
    value.onData((chunk) => {
      output += chunk;
    });
    value.onExit((exit) => {
      if (exit.attachmentLost) attachmentLost = true;
      else failed = true;
    });
  },
  libraryOverlayFor: () => ({ root: home, harness: "codex", processEnv: { CODEX_HOME: home } }),
});
async function waitFor(needle: string) {
  const until = Date.now() + 60000;
  while (Date.now() < until) {
    if (output.toLowerCase().includes(needle.toLowerCase())) return;
    if (failed) throw new Error("Real PTY startup failed");
    await Bun.sleep(100);
  }
  throw new Error("Real PTY did not produce " + needle);
}
try {
  await runner.startCodexPtySession(
    session,
    {
      id: "ctx",
      hostId: "live",
      path: cwd,
      type: "repo_main",
      label: "scratch",
      createdAt: stamp,
      lastUsedAt: stamp,
    },
    { kind: "start", prompt: session.prompt, launchOptions: { runtimeMode: "approval-required" } },
  );
  await waitFor("437");
  output = "";
  term!.writeLine!(
    "Add five to your previous numeric answer. Reply only with the resulting number.",
  );
  await waitFor("442");
  term!.writeLine!(
    "Run a shell command that sleeps for thirty seconds, then reply with the word finished.",
  );
  await Bun.sleep(3000);
  term!.write("\x03");
  let interruptedTurn = false,
    controlRecovery = false;
  if (process.argv.includes("--continuity")) {
    await waitFor("interrupted");
    interruptedTurn = true;
    const endpoint = rmuxEndpointForSession(session.id);
    const detach = Bun.spawnSync([
      requireRmuxPath(),
      "-L",
      endpoint.socketName,
      "detach-client",
      "-s",
      endpoint.sessionName,
    ]);
    if (detach.exitCode !== 0) throw new Error(detach.stderr.toString());
    const deadline = Date.now() + 5000;
    while (!attachmentLost && Date.now() < deadline) await Bun.sleep(50);
    if (!attachmentLost)
      throw new Error("Native control loss did not report unavailable evidence.");
    output = "";
    term = attachTerminalBackend(session.id, {
      cwd,
      env: { ...process.env, CODEX_HOME: home },
      cols: 120,
      rows: 40,
    });
    term.onData((chunk) => {
      output += chunk;
    });
    term.writeLine!("Add three to your last numeric result. Reply only with the number.");
    await waitFor("445");
    controlRecovery = true;
    await term.stop!();
  }
  console.log(
    JSON.stringify({
      harness: Bun.spawnSync(["codex", "--version"]).stdout.toString().trim(),
      transport: "codex-pty",
      backend: "rmux",
      model: "gpt-6-astra",
      start: true,
      followUp: true,
      interruptKeyDelivered: true,
      interruptedTurn,
      nativeControlRecovery: controlRecovery,
      confirmedStop: controlRecovery,
    }),
  );
} finally {
  term?.kill();
  await rm(root, { recursive: true, force: true });
}
