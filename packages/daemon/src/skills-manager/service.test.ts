import { directorySha } from "../library/skill-files";
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { HostRecord, SessionRecord } from "@agent-canvas/shared";
import { createSkillsManagerService, SkillsManagerProcess } from "./service";
import { createSkillsManagerCatalog } from "./catalog";
import { createDaemonHttpServer } from "../http-server";
import { requestSignaturePayload, signPayload } from "../auth/signing";
import { httpError } from "../http";
import { initializeDaemonDatabase } from "../db/schema";
import { listManagedSkills, persistManagedSkill } from "../library/managed-skill-store";
import {
  managedSkillAssetPath,
  readManagedSkillPayload,
  writeManagedSkillPayload,
} from "../library/managed-skill-files";
import {
  materializeSessionLibraryOverlay,
  sessionLibraryOverlayRuntime,
} from "../sessions/session-library-overlay";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const artifact = resolve(
  import.meta.dir,
  "../../../../.evaluation-artifacts/skills-manager-acceptance",
);
mkdirSync(artifact, { recursive: true });
function fixture(hostId: string) {
  const dataDir = mkdtempSync(join(artifact, `${hostId}-`));
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const catalog = createSkillsManagerCatalog({ dataDir, hostId, db });
  const service = createSkillsManagerService({
    hostId,
    dataDir,
    listHosts: () => [],
    fetchSignedJson: async () => {
      throw new Error("Unexpected remote call");
    },
    assertLocalWritable() {},
    assertHostWritable() {},
    afterMutation: (engine) => catalog.refresh(engine),
  });
  cleanups.push(async () => {
    await service.close();
    db.close();
  });
  return { dataDir, db, catalog, service };
}
function source(root: string, name = "canonical-proof") {
  const path = join(root, `source-${name}`);
  mkdirSync(join(path, "references"), { recursive: true });
  writeFileSync(
    join(path, "SKILL.md"),
    `---\nname: ${name}\ndescription: Canonical test skill\n---\nReply CANONICAL_HOST_ENGINE_OK.\n`,
  );
  writeFileSync(join(path, "references/proof.txt"), "Same supporting bytes.\n");
  return path;
}
const keys = generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
function headers(path: string, body: string) {
  const timestamp = new Date().toISOString();
  const nonce = randomUUID();
  return {
    "content-type": "application/json",
    "x-agent-canvas-host-id": "host-a",
    "x-agent-canvas-timestamp": timestamp,
    "x-agent-canvas-nonce": nonce,
    "x-agent-canvas-signature": signPayload(
      keys.privateKey,
      requestSignaturePayload("POST", path, timestamp, nonce, body),
    ),
  };
}
async function server(
  service: ReturnType<typeof createSkillsManagerService>,
  readOnly: () => boolean,
) {
  const server = createDaemonHttpServer({
    bindHost: "127.0.0.1",
    port: 0,
    skillsManager: service,
    getTrustRecord: (id: string) =>
      id === "host-a" ? { publicKey: keys.publicKey, readOnly: readOnly() } : undefined,
    externalData: { allowedOrigins: [] },
    humanControl: { allowedOrigins: [] },
    credentialBackends: { allowedOrigins: [] },
    backupActions: {},
    systemActions: {},
    hostActions: {},
    sessionActions: {},
    projectActions: {},
    secretsActions: {},
    attentionActions: {},
    speechActions: {},
    canvasActions: {},
    eventsActions: {},
    previewActions: {},
    libraryActions: {},
    usageActions: {},
    integrationMcp: {},
    integrationSetupMcp: {},
    workflowActions: {},
  } as unknown as Parameters<typeof createDaemonHttpServer>[0]);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("No address");
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await new Promise<void>((r) => {
      server.close(() => r());
      server.closeAllConnections();
    });
  }
  cleanups.push(close);
  return { base: `http://127.0.0.1:${addr.port}`, close };
}
test("real signed host transport confines install/deploy to the selected peer and rejects identity, read-only, and disconnect failures", async () => {
  const b = fixture("host-b");
  let peerReadOnly = false;
  const tcp = await server(b.service, () => peerReadOnly);
  const host = { id: "host-b", address: tcp.base, pairing: { state: "paired" } } as HostRecord;
  const a = fixture("host-a");
  await a.service.close();
  const service = createSkillsManagerService({
    hostId: "host-a",
    dataDir: a.dataDir,
    listHosts: () => [host],
    assertLocalWritable() {},
    assertHostWritable() {},
    fetchSignedJson: async <T>(
      _host: HostRecord,
      url: string,
      _timeout?: number,
      init?: RequestInit,
    ) => {
      const body = String(init?.body ?? "");
      const response = await fetch(url, { ...init, headers: headers(new URL(url).pathname, body) });
      const value = await response.json();
      if (!response.ok) throw httpError(response.status, value.error);
      return value as T;
    },
  });
  cleanups.push(() => service.close());
  const invoke = (command: string, args: Record<string, unknown> = {}) =>
    service.invoke("host-b", command, args);
  await invoke("set_all_tools_enabled", { enabled: false });
  const path = source(b.dataDir);
  await invoke("set_custom_tool_path", { key: "codex", path: join(b.dataDir, "agent/skills") });
  await invoke("set_tool_enabled", { key: "codex", enabled: true });
  await invoke("install_local", { sourcePath: path, name: null });
  const skills = (await invoke("__catalog")) as Array<{ id: string; central_path: string }>;
  expect(skills).toHaveLength(1);
  expect(await service.invoke("host-a", "__catalog")).toEqual([]);
  await invoke("sync_skill_to_tool", { skillId: skills[0].id, tool: "codex" });
  expect(
    readFileSync(join(b.dataDir, "agent/skills/canonical-proof/references/proof.txt"), "utf8"),
  ).toBe("Same supporting bytes.\n");
  expect(existsSync(join(a.dataDir, "agent/skills"))).toBe(false);
  peerReadOnly = true;
  await expect(invoke("set_settings", { key: "proof", value: "bad" })).rejects.toMatchObject({
    status: 403,
  });
  peerReadOnly = false;
  const wrong = "/api/skills-manager/hosts/host-a/invoke";
  const body = JSON.stringify({ command: "__catalog" });
  const rejected = await fetch(tcp.base + wrong, {
    method: "POST",
    headers: headers(wrong, body),
    body,
  });
  expect(rejected.status).toBe(409);
  const route = "/api/skills-manager/hosts/host-b/invoke";
  const signed = headers(route, body);
  signed["x-agent-canvas-signature"] = "tampered";
  expect((await fetch(tcp.base + route, { method: "POST", headers: signed, body })).status).toBe(
    401,
  );
  expect(
    (
      await fetch(tcp.base + route, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://untrusted.example" },
        body,
      })
    ).status,
  ).toBe(403);
  await tcp.close();
  await expect(invoke("set_settings", { key: "proof", value: "unknown" })).rejects.toMatchObject({
    status: 503,
  });
  expect(await service.invoke("host-a", "get_settings", { key: "proof" })).toBeNull();
}, 30_000);
test("canonical projection preserves references, checks migration preview, maps contexts, and supplies the same files to the real session overlay", async () => {
  const f = fixture("host-c");
  await f.service.invoke("host-c", "set_all_tools_enabled", { enabled: false });
  const legacy = {
    id: "old-reference",
    skillId: "old-skill",
    name: "canonical-proof",
    desc: "Existing skill",
    revision: "old-pinned-revision",
    files: ["SKILL.md", "references/proof.txt"],
    ownerHostId: "host-c",
    sourceVariantIds: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const original = source(f.dataDir);
  legacy.revision = directorySha(original);
  writeManagedSkillPayload({
    dataDir: f.dataDir,
    assetId: legacy.id,
    replace: false,
    payload: {
      name: legacy.name,
      desc: legacy.desc,
      files: legacy.files.map((path) => ({
        path,
        content: readFileSync(join(original, path)).toString("base64"),
      })),
    },
  });
  persistManagedSkill(f.db, legacy);
  const preview = f.catalog.preview();
  expect(preview.skills).toHaveLength(1);
  expect(await f.service.engine.invoke("__catalog")).toEqual([]);
  await expect(f.catalog.adopt(f.service.engine, "stale")).rejects.toMatchObject({ status: 409 });
  await f.catalog.adopt(f.service.engine, preview.revision);
  await f.catalog.refresh(f.service.engine);
  const projected = listManagedSkills(f.db);
  expect(projected).toHaveLength(1);
  expect(projected[0].id).toBe(legacy.id);
  expect(projected[0].revision).toBe(legacy.revision);
  const canonical = managedSkillAssetPath(f.dataDir, legacy.id);
  expect(canonical).not.toBe(join(f.dataDir, "library/managed-skills", legacy.id));
  expect(readManagedSkillPayload(f.dataDir, projected[0]).files[1].content).toBe(
    Buffer.from("Same supporting bytes.\n").toString("base64"),
  );
  expect(() =>
    writeManagedSkillPayload({
      dataDir: f.dataDir,
      assetId: legacy.id,
      replace: true,
      payload: { name: legacy.name, desc: legacy.desc, files: [] },
    }),
  ).toThrow("Skills Manager");
  const project = join(f.dataDir, "project");
  mkdirSync(project);
  await f.catalog.registerContexts(f.service.engine, [
    { id: "context-proof", path: project, name: "Fixture project", hostId: "host-c" },
  ]);
  expect(existsSync(join(project, ".claude"))).toBe(false);
  const projects = (await f.service.engine.invoke("get_projects")) as Array<{
    id: string;
    path: string;
  }>;
  expect(projects.some((p) => p.path === project)).toBe(true);
  const id = projects.find((p) => p.path === project)!.id;
  await f.service.engine.invoke("remove_project", { id });
  await f.catalog.registerContexts(f.service.engine, [
    { id: "context-proof", path: project, hostId: "host-c" },
  ]);
  expect(await f.service.engine.invoke("get_projects")).toEqual([]);
  expect(existsSync(project)).toBe(true);
  const session = {
    id: "session-proof",
    runtimeAdapter: "claude-code",
    launchOptions: {
      libraryOverlay: { items: [{ kind: "skill", assetId: legacy.id, revision: legacy.revision }] },
    },
  } as SessionRecord;
  await materializeSessionLibraryOverlay({
    dataDir: f.dataDir,
    db: f.db,
    session,
    transport: "claude-sdk",
  });
  const runtime = sessionLibraryOverlayRuntime(f.dataDir, session)!;
  expect(
    readFileSync(join(runtime.claudePluginDir!, "skills/canonical-proof/SKILL.md"), "utf8"),
  ).toBe(readFileSync(join(canonical, "SKILL.md"), "utf8"));
  writeFileSync(
    join(canonical, "SKILL.md"),
    "---\nname: canonical-proof\n---\nChanged canonical content\n",
  );
  expect(() => readManagedSkillPayload(f.dataDir, projected[0])).toThrow(
    "Canonical skill content changed",
  );
  await f.catalog.refresh(f.service.engine);
  expect(listManagedSkills(f.db)[0].revision).not.toBe(legacy.revision);
  await expect(
    materializeSessionLibraryOverlay({
      dataDir: f.dataDir,
      db: f.db,
      session,
      transport: "claude-sdk",
    }),
  ).rejects.toThrow();
}, 30_000);

test("real upstream commands cover the UI API and perform source diff/update, project export, presets and Git snapshot recovery", async () => {
  const f = fixture("host-features");
  const invoke = (command: string, args: Record<string, unknown> = {}) =>
    f.service.invoke("host-features", command, args);
  const caps = (await invoke("__capabilities")) as { commands: string[] };
  const manifest = (await import("../../../skills-manager-adapter/upstream.json")).default;
  const covered = new Set([
    ...caps.commands,
    "app_exit",
    "restart_app",
    "hide_to_tray",
    "update_install_blocker",
  ]);
  expect(manifest.commands.filter((c) => !covered.has(c))).toEqual([]);
  await invoke("set_all_tools_enabled", { enabled: false });
  await invoke("set_custom_tool_path", { key: "codex", path: join(f.dataDir, "codex/skills") });
  await invoke("set_tool_enabled", { key: "codex", enabled: true });
  const path = source(f.dataDir);
  await invoke("install_local", { sourcePath: path, name: null });
  const records = (await invoke("__catalog")) as Array<{ id: string; central_path: string }>;
  const skill = records[0];
  writeFileSync(join(path, "references/proof.txt"), "Updated source bytes.\n");
  const diff = await invoke("get_skill_source_diff", { skillId: skill.id });
  expect(JSON.stringify(diff)).toContain("proof.txt");
  await invoke("reimport_local_skill", { skillId: skill.id });
  expect(readFileSync(join(skill.central_path, "references/proof.txt"), "utf8")).toBe(
    "Updated source bytes.\n",
  );
  const projectPath = join(f.dataDir, "workspace");
  mkdirSync(projectPath);
  const project = (await invoke("add_project", { path: projectPath })) as { id: string };
  await invoke("export_skill_to_project", {
    skillId: skill.id,
    projectId: project.id,
    agents: ["codex"],
  });
  const targets = await invoke("get_project_agent_targets", { projectId: project.id });
  expect(JSON.stringify(targets)).toContain("codex");
  const preset = (await invoke("create_preset", {
    name: "Test deployment",
    description: null,
    icon: null,
  })) as { id: string };
  await invoke("add_skill_to_preset", { presetId: preset.id, skillId: skill.id });
  expect(JSON.stringify(await invoke("get_skills_for_preset", { presetId: preset.id }))).toContain(
    "canonical-proof",
  );
  await invoke("git_backup_init");
  const tag = (await invoke("git_backup_create_snapshot")) as string;
  writeFileSync(join(skill.central_path, "references/proof.txt"), "After snapshot bytes.\n");
  await invoke("git_backup_commit", { message: "After recovery point" });
  await invoke("git_backup_restore_version", { tag });
  expect(readFileSync(join(skill.central_path, "references/proof.txt"), "utf8")).toBe(
    "Updated source bytes.\n",
  );
  await invoke("install_git", {
    repoUrl: "https://github.com/xingkongliang/skills-manager/tree/main/skills/manage-skills",
    name: null,
  });
  const all = (await invoke("__catalog")) as Array<{ name: string; central_path: string }>;
  const management = all.find((s) => s.name === "manage-skills")!;
  expect(readFileSync(join(management.central_path, "SKILL.md"), "utf8")).toContain(
    join(f.dataDir, "library/skills-manager/bin"),
  );
  const cli = Bun.spawn(
    [join(f.dataDir, "library/skills-manager/bin/skills-manager-cli"), "--json", "skills", "list"],
    { stdout: "pipe", stderr: "pipe" },
  );
  expect(await cli.exited).toBe(0);
  expect(await new Response(cli.stdout).text()).toContain("canonical-proof");
  const exported = (await invoke("export_logs_zip")) as {
    download: { base64: string; name: string };
  };
  expect(exported.download.name).toEndWith(".zip");
  expect(Buffer.from(exported.download.base64, "base64").subarray(0, 2).toString()).toBe("PK");
}, 30_000);

test("real Git remote conflict remains explicit and can be resolved through the upstream backup commands", async () => {
  const { execFileSync } = await import("node:child_process");
  const a = fixture("merge-a"),
    b = fixture("merge-b");
  const remote = join(a.dataDir, "backup.git");
  execFileSync("git", ["init", "--bare", remote], { stdio: "ignore" });
  execFileSync("git", ["-C", remote, "config", "http.receivepack", "true"]);
  const gitServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const body = Buffer.from(await request.arrayBuffer());
      const child = Bun.spawn(["git", "http-backend"], {
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: a.dataDir,
          GIT_HTTP_EXPORT_ALL: "1",
          REQUEST_METHOD: request.method,
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          CONTENT_TYPE: request.headers.get("content-type") ?? "",
          CONTENT_LENGTH: String(body.length),
          HTTP_GIT_PROTOCOL: request.headers.get("git-protocol") ?? "",
        },
        stdin: body,
        stdout: "pipe",
        stderr: "pipe",
      });
      const output = Buffer.from(await new Response(child.stdout).arrayBuffer());
      await child.exited;
      const split = output.indexOf("\r\n\r\n");
      if (split < 0) return new Response("CGI failed", { status: 500 });
      const headers = new Headers();
      let status = 200;
      for (const line of output.subarray(0, split).toString().split("\r\n")) {
        const at = line.indexOf(":");
        if (at < 0) continue;
        const key = line.slice(0, at);
        const value = line.slice(at + 1).trim();
        if (key.toLowerCase() === "status") status = Number(value.split(" ")[0]);
        else headers.append(key, value);
      }
      return new Response(new Uint8Array(output.subarray(split + 4)), { status, headers });
    },
  });
  cleanups.push(async () => {
    await gitServer.stop(true);
  });
  const remoteUrl = `http://127.0.0.1:${gitServer.port}/backup.git`;
  for (const f of [a, b]) {
    await f.service.engine.invoke("set_all_tools_enabled", { enabled: false });
    await f.service.engine.invoke("set_settings", { key: "merge_engine", value: "object" });
  }
  const sourcePath = source(a.dataDir, "merge-proof");
  await a.service.engine.invoke("install_local", { sourcePath, name: null });
  await a.service.engine.invoke("git_backup_init");
  await a.service.engine.invoke("git_backup_set_remote", { url: remoteUrl });
  await a.service.engine.invoke("git_backup_push");
  await b.service.engine.invoke("git_backup_clone", { url: remoteUrl, setAside: [] });
  const left = (
    (await a.service.engine.invoke("__catalog")) as Array<{ id: string; central_path: string }>
  )[0];
  const right = (
    (await b.service.engine.invoke("__catalog")) as Array<{ id: string; central_path: string }>
  )[0];
  expect(left.id).toBe(right.id);
  await a.catalog.refresh(a.service.engine);
  await b.catalog.refresh(b.service.engine);
  expect(listManagedSkills(a.db)[0].id).not.toBe(listManagedSkills(b.db)[0].id);
  writeFileSync(join(left.central_path, "references/proof.txt"), "Remote branch content.\n");
  writeFileSync(join(right.central_path, "references/proof.txt"), "Local branch content.\n");
  await a.service.engine.invoke("git_backup_commit", { message: "Remote edit" });
  await a.service.engine.invoke("git_backup_push");
  await b.service.engine.invoke("git_backup_commit", { message: "Local edit" });
  await b.service.engine.invoke("git_backup_pull");
  const pending = (await b.service.engine.invoke("git_backup_pending_conflicts")) as Array<{
    skill_id: string;
  }>;
  expect(pending.some((p) => p.skill_id === right.id)).toBe(true);
  const safety = await b.service.engine.invoke("git_backup_resolve_conflict", {
    skillId: right.id,
    action: "keep_local",
  });
  expect(typeof safety).toBe("string");
  expect(await b.service.engine.invoke("git_backup_pending_conflicts")).toEqual([]);
  expect(readFileSync(join(right.central_path, "references/proof.txt"), "utf8")).toBe(
    "Local branch content.\n",
  );
}, 30_000);

test("a native spawn failure rejects its call and does not hang concurrent shutdown", async () => {
  const root = mkdtempSync(join(artifact, "failed-process-"));
  // A directory is present but cannot be executed: this exercises real spawn failure.
  const engine = new SkillsManagerProcess(join(root, "data"), root);
  const request = engine.invoke("__capabilities");
  const closed = engine.close();
  await expect(request).rejects.toMatchObject({ status: 503 });
  await closed;
}, 5_000);
