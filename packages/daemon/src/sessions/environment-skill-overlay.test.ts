import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ProviderTransport, SessionRecord } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { enableProjectEnvironments } from "../secrets/project-environment-enrollment";
import {
  materializeSessionLibraryOverlay as materializeOverlay,
  sessionLibraryOverlayRuntime,
} from "./session-library-overlay";

const roots: string[] = [];
function materializeSessionLibraryOverlay(options: Parameters<typeof materializeOverlay>[0]) {
  return materializeOverlay({ hostHomeDir: join(options.dataDir, "host-home"), ...options });
}
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
test("private environment skill follows current local clone opt-in across native harness layouts", async () => {
  const root = await mkdtemp(join(tmpdir(), "ac-environment-skill-"));
  roots.push(root);
  const cwd = join(root, "repo"),
    dataDir = join(root, "data");
  await mkdir(join(cwd, ".agent-canvas"), { recursive: true });
  await promisify(execFile)("git", ["init", "-q", cwd]);
  await writeFile(
    join(cwd, ".agent-canvas/environments.json"),
    JSON.stringify({ version: 1, environments: {} }),
  );
  await writeFile(join(cwd, "AGENTS.md"), "Team instructions.\n");
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.prepare(
    "INSERT INTO filesystem_contexts (id,host_id,path,type,label,created_at,last_used_at) VALUES (?,?,?,?,?,?,?)",
  ).run("ctx", "local", cwd, "repo", "repo", "now", "now");
  const session = (adapter: SessionRecord["runtimeAdapter"]): SessionRecord => ({
    id: adapter,
    hostId: "local",
    contextId: "ctx",
    runtimeAdapter: adapter,
    title: "Environment skill",
    prompt: "Task stays unchanged",
    status: "created",
    createdAt: "now",
    updatedAt: "now",
    launchOptions: { libraryOverlay: { items: [] } },
  });
  const skillFile = (record: SessionRecord) => {
    const runtime = sessionLibraryOverlayRuntime(dataDir, record)!;
    return join(
      runtime.claudePluginDir
        ? join(runtime.claudePluginDir, "skills")
        : (runtime.skillsDirectory ?? join(runtime.processEnv!.CODEX_HOME!, "skills")),
      "agent-canvas-environments/SKILL.md",
    );
  };
  for (const [adapter, transport] of [
    ["codex-cli", "codex-app-server"],
    ["claude-code", "claude-sdk"],
    ["opencode", "opencode-sdk"],
  ] as Array<[SessionRecord["runtimeAdapter"], ProviderTransport]>) {
    const record = session(adapter);
    await materializeSessionLibraryOverlay({
      db,
      dataDir,
      session: record,
      transport,
      wtPath: "",
      sourceCodexHome: join(root, "account"),
    });
    expect(await Bun.file(skillFile(record)).exists()).toBe(false);
  }
  await enableProjectEnvironments(cwd);
  for (const [adapter, transport] of [
    ["codex-cli", "codex-app-server"],
    ["claude-code", "claude-sdk"],
    ["opencode", "opencode-sdk"],
  ] as Array<[SessionRecord["runtimeAdapter"], ProviderTransport]>) {
    const record = session(adapter);
    await materializeSessionLibraryOverlay({
      db,
      dataDir,
      session: record,
      transport,
      wtPath: "",
      sourceCodexHome: join(root, "account"),
    });
    expect(await readFile(skillFile(record), "utf8")).toBe(
      await readFile(
        join(import.meta.dir, "../secrets/skills/agent-canvas-environments/SKILL.md"),
        "utf8",
      ),
    );
    expect(record.prompt).toBe("Task stays unchanged");
  }
  expect(await readFile(join(cwd, "AGENTS.md"), "utf8")).toBe("Team instructions.\n");
  expect(
    await Bun.file(join(cwd, ".claude/skills/agent-canvas-environments/SKILL.md")).exists(),
  ).toBe(false);
  expect(
    await Bun.file(join(cwd, ".agents/skills/agent-canvas-environments/SKILL.md")).exists(),
  ).toBe(false);

  // A persisted old snapshot must not carry opt-in to a different local context.
  const other = join(root, "other");
  await mkdir(other);
  await promisify(execFile)("git", ["init", "-q", other]);
  db.prepare("UPDATE filesystem_contexts SET path = ? WHERE id = 'ctx'").run(other);
  const relocated = session("claude-code");
  relocated.contextSnapshot = { contextId: "ctx", label: "old", path: cwd, type: "repo_worktree" };
  await materializeSessionLibraryOverlay({
    db,
    dataDir,
    session: relocated,
    transport: "claude-sdk",
    wtPath: "",
  });
  expect(await Bun.file(skillFile(relocated)).exists()).toBe(false);
  db.close();
});
