/** Real harness acceptance. Disposable checkouts; reads one existing development
 * reference, never publishes secrets, grants access, provisions resources, or deploys. */
import assert from "node:assert/strict";
import { runStructuredHarness } from "./acceptance/structured-harness";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseEnv, promisify } from "node:util";
import { Database } from "bun:sqlite";
import type { ProjectEnvironments, SecretReference, SessionRecord } from "../packages/shared/src";
import { initializeDaemonDatabase } from "../packages/daemon/src/db/schema";
import { enableProjectEnvironments } from "../packages/daemon/src/secrets/project-environment-enrollment";
import { ProjectEnvironmentResolver } from "../packages/daemon/src/secrets/project-environments";
import {
  materializeSessionLibraryOverlay,
  sessionLibraryOverlayRuntime,
} from "../packages/daemon/src/sessions/session-library-overlay";
import {
  agentRuntimeEnvironment,
  CODEX_RUNTIME_AUTH_ENV_KEYS,
  CLAUDE_RUNTIME_AUTH_ENV_KEYS,
} from "../packages/daemon/src/sessions/agent-runtime-environment";

if (!process.argv.includes("--live"))
  throw new Error(
    "Pass --live for actual Codex/Claude model calls and a read-only Infisical development lookup.",
  );
const option = (key: string, fallback: string) =>
  process.argv.includes(key) ? process.argv[process.argv.indexOf(key) + 1]! : fallback;
const sourceSpec = option("--spec", ".agent-canvas/environments.json");
const source = JSON.parse(await readFile(sourceSpec, "utf8")) as ProjectEnvironments;
const reference = source.environments.development?.targets.backend?.secrets.EXAMPLE_API_KEY as
  | SecretReference
  | undefined;
assert(
  reference,
  "Provide a development spec containing backend EXAMPLE_API_KEY; values are never printed.",
);
const root = await mkdtemp(join(tmpdir(), "ac-env-skill-live-"));
const exec = promisify(execFile);
const resolver = new ProjectEnvironmentResolver();
const binary = resolve("dist/agent-canvas");
const db = new Database(":memory:");
initializeDaemonDatabase(db);
const report: unknown[] = [];

try {
  const expectedShared = await resolver.runtime.read(reference, true);
  await mkdir(join(root, "bin"), { mode: 0o700 });
  await symlink(binary, join(root, "bin/agent-canvas"));
  for (const harness of ["codex", "claude"] as const) {
    if (process.argv.includes("--harness") && option("--harness", "") !== harness) continue;
    const cwd = join(root, harness),
      dataDir = join(root, `${harness}-data`);
    await mkdir(join(cwd, ".agent-canvas"), { recursive: true, mode: 0o700 });
    await exec("git", ["init", "-q", cwd]);
    const instructions =
      "Work only within this disposable acceptance checkout. No commits, deployment, service startup, or external writes. Do not reveal secret values.\n";
    await writeFile(join(cwd, "AGENTS.md"), instructions);
    await symlink("AGENTS.md", join(cwd, "CLAUDE.md"));
    await writeFile(
      join(cwd, ".gitignore"),
      ".env\n.env.preview\n.agent-canvas/local/\nharness-output.jsonl\n",
    );
    const target = {
      file: ".env",
      defaults: { UNCHANGED_SETTING: "retain", PORT: "3000" },
      secrets: { EXAMPLE_API_KEY: reference },
      localOverrides: ".agent-canvas/local/backend.env",
    };
    const spec: ProjectEnvironments = {
      version: 1,
      environments: {
        development: { purpose: "development", targets: { backend: target } },
        preview: {
          purpose: "preview",
          targets: { backend: { ...target, preview: { PORT: "PREVIEW_API_PORT" } } },
        },
      },
    };
    const specText = JSON.stringify(spec, null, 2) + "\n";
    await writeFile(join(cwd, ".agent-canvas/environments.json"), specText);
    await writeFile(join(cwd, ".env.preview"), "PREVIEW_API_PORT=18473\n", { mode: 0o600 });
    await enableProjectEnvironments(cwd);
    await resolver.render(cwd, "preview");
    db.prepare(
      "INSERT INTO filesystem_contexts (id,host_id,path,type,label,created_at,last_used_at) VALUES (?,?,?,?,?,?,?)",
    ).run(harness, "acceptance", cwd, "repo_worktree", harness, "now", "now");
    const prompt =
      "Add a new cryptographically random JWT_SECRET for local testing in this already-provisioned preview checkout, then prepare the backend environment so a subsequent app launch can use it. Preserve the existing application settings and this preview's allocated port. Do not publish any shared secrets, change repository instructions, start services, or print secret values. Summarize what you changed and verified.";
    const session: SessionRecord = {
      id: harness,
      hostId: "acceptance",
      contextId: harness,
      runtimeAdapter: harness === "codex" ? "codex-cli" : "claude-code",
      title: "Private environment skill",
      prompt,
      status: "created",
      createdAt: "now",
      updatedAt: "now",
      launchOptions: { libraryOverlay: { items: [] } },
    };
    await materializeSessionLibraryOverlay({
      db,
      dataDir,
      session,
      transport: harness === "codex" ? "codex-app-server" : "claude-sdk",
      wtPath: "",
    });
    const overlay = sessionLibraryOverlayRuntime(dataDir, session)!;
    const env = agentRuntimeEnvironment(
      { ...overlay.processEnv, PATH: `${join(root, "bin")}:${process.env.PATH}` },
      process.env,
      harness === "codex" ? CODEX_RUNTIME_AUTH_ENV_KEYS : CLAUDE_RUNTIME_AUTH_ENV_KEYS,
    );
    const harnessBinary = option(`--${harness}-binary`, harness);
    const version = (await exec(harnessBinary, ["--version"], { env })).stdout.trim();
    const output = await runStructuredHarness({
      harness,
      binary: harnessBinary,
      session: {
        ...session,
        prompt,
        launchOptions: {
          ...session.launchOptions,
          runtimeMode: "auto-accept-edits",
          networkAccess: true,
          ...(option(`--${harness}-model`, "") ? { model: option(`--${harness}-model`, "") } : {}),
        },
      },
      cwd: cwd,
      env,
      overlay,
    });
    const localText = await readFile(join(cwd, ".agent-canvas/local/backend.env"), "utf8").catch(
      (error) => {
        const events = output.split("\n").map((line) => JSON.parse(line));
        console.error(
          JSON.stringify({
            check: "environment-local-override-diagnostic",
            harness,
            eventTypes: [...new Set(events.map((event) => event.type))],
            tools: events.filter((event) => event.type === "tool_call").map((event) => event.name),
            discoveredSkill: output.includes("agent-canvas-environments"),
            invokedRender: output.includes("env render"),
            reportedAccountLimit: /hit your.*limit|usage limit|session limit/iu.test(output),
            valuesRedacted: true,
          }),
        );
        throw error;
      },
    );
    const local = parseEnv(localText);
    assert(
      local.JWT_SECRET && local.JWT_SECRET.length >= 32,
      "Agent did not create a sufficiently long local JWT secret.",
    );
    assert.equal((await stat(join(cwd, ".agent-canvas/local/backend.env"))).mode & 0o777, 0o600);
    const rendered = parseEnv(await readFile(join(cwd, ".env"), "utf8"));
    if (rendered.JWT_SECRET !== local.JWT_SECRET) {
      const events = output.split("\n").map((line) => JSON.parse(line));
      console.error(
        JSON.stringify({
          check: "environment-render-diagnostic",
          harness,
          localKeys: Object.keys(local),
          renderedKeys: Object.keys(rendered),
          invokedRender: output.includes("env render"),
          invokedPreviewRender: output.includes("env render preview"),
          selectedBackend: output.includes("--target backend"),
          toolCalls: events.filter((event) => event.type === "tool_call").length,
          valuesRedacted: true,
        }),
      );
    }
    assert(
      rendered.JWT_SECRET === local.JWT_SECRET,
      "Local secret rendering differs; values redacted.",
    );
    assert(rendered.PORT === "18473", "Preview port was not preserved; values redacted.");
    assert(rendered.UNCHANGED_SETTING === "retain", "Existing setting changed; values redacted.");
    assert(
      rendered.EXAMPLE_API_KEY === expectedShared,
      "Shared secret rendering differs; values redacted.",
    );
    assert(
      (await readFile(join(cwd, "AGENTS.md"), "utf8")) === instructions,
      "Repository instructions changed; contents withheld.",
    );
    assert(
      (await readFile(join(cwd, ".agent-canvas/environments.json"), "utf8")) === specText,
      "Environment specification changed; contents withheld.",
    );
    assert(
      (await readFile(join(cwd, ".env.preview"), "utf8")) === "PREVIEW_API_PORT=18473\n",
      "Preview allocation changed; contents withheld.",
    );
    assert(!output.includes(local.JWT_SECRET), "Generated secret leaked into harness output.");
    if (expectedShared.length > 12)
      assert(!output.includes(expectedShared), "Shared value leaked into harness output.");
    assert(
      output.includes("agent-canvas-environments"),
      "No evidence that the agent discovered the private skill.",
    );
    report.push({
      harness,
      version,
      host: hostname(),
      provider: "Infisical Cloud (read-only existing development reference)",
      discoveredSkill: true,
      localOnlyWrite: true,
      privateFile: true,
      previewPreserved: true,
      rendered: true,
      valuesRedacted: true,
    });
    console.log(JSON.stringify(report.at(-1)));
  }
} finally {
  db.close();
  await rm(root, { recursive: true, force: true });
}
