import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LibraryManagedSkill, LibraryPreset, SessionRecord } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { persistLibraryPreset } from "../library/composition-store";
import { writeManagedSkillPayload } from "../library/managed-skill-files";
import { persistManagedSkill } from "../library/managed-skill-store";
import { persistMcpDefinition } from "../library/mcp-registry-store";
import {
  pinnedManagedSkillDigest,
  pinnedMcpDefinitionDigest,
} from "../library/pinned-asset-digest";
import { readManagedSkillPayload } from "../library/managed-skill-files";
import { getMcpDefinition } from "../library/mcp-registry-store";
import {
  materializeSessionLibraryOverlay as materializeOverlay,
  clearSessionLibraryOverlay,
  removeSessionLibraryOverlay,
  resolveSessionLibraryOverlay,
  sessionLibraryOverlayRuntime,
} from "./session-library-overlay";

const roots: string[] = [];

function materializeSessionLibraryOverlay(options: Parameters<typeof materializeOverlay>[0]) {
  return materializeOverlay({ hostHomeDir: join(options.dataDir, "host-home"), ...options });
}

test("Codex authoring overlay exposes the scoped MCP without host tool skills or ambient execution tools", async () => {
  const { db, dataDir } = fixture();
  const hostHomeDir = join(dataDir, "host-home");
  mkdirSync(join(hostHomeDir, ".codex"), { recursive: true });
  writeFileSync(
    join(hostHomeDir, ".codex/config.toml"),
    '[mcp_servers.ambient]\ncommand = "host-tool"\n',
  );
  const record = session("codex-cli", []);
  await materializeSessionLibraryOverlay({
    db,
    dataDir,
    session: record,
    transport: "codex-app-server",
    additionalMcps: [
      {
        name: "agent-canvas",
        config: { transport: "http", url: "http://127.0.0.1:4127/mcp/workflow-authoring" },
      },
    ],
  });
  const runtime = sessionLibraryOverlayRuntime(dataDir, record)!;
  expect(runtime.workflowAuthoring).toBe(true);
  const config = readFileSync(join(runtime.root, "codex-home", "config.toml"), "utf8");
  expect(config).toContain("shell_tool = false");
  expect(config).toContain("plugins = false");
  expect(config).toContain("skip_host_skill_discovery = true");
  expect(config).toContain("/mcp/workflow-authoring");
  expect(config).not.toContain("shell_environment_policy");
  expect(config).not.toContain("ambient");
  expect(runtime.processEnv!.HOME).toBe(join(runtime.root, "home"));
  expect(
    existsSync(join(runtime.root, "home", ".agents", "skills", "agent-canvas-environments")),
  ).toBe(false);
  db.close();
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = join(tmpdir(), `agent-canvas-session-overlay-${crypto.randomUUID()}`);
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  roots.push(root);
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const now = "2026-07-16T00:00:00.000Z";
  const skill: LibraryManagedSkill = {
    id: "managed-review",
    skillId: "review",
    name: "review",
    desc: "Review skill",
    revision: "rev-review",
    files: ["SKILL.md", "references/checks.md"],
    ownerHostId: "host-a",
    sourceVariantIds: ["source-review"],
    createdAt: now,
    updatedAt: now,
  };
  writeManagedSkillPayload({
    dataDir,
    assetId: skill.id,
    replace: false,
    payload: {
      name: skill.name,
      desc: skill.desc,
      files: [
        { path: "SKILL.md", content: Buffer.from("Use the review skill.\n").toString("base64") },
        {
          path: "references/checks.md",
          content: Buffer.from("Check behavior.\n").toString("base64"),
        },
      ],
    },
  });
  persistManagedSkill(db, skill);
  persistMcpDefinition(db, {
    id: "ios-mcp",
    name: "ios-mcp",
    desc: "iOS tools",
    transport: "stdio",
    source: "discovered",
    repo: null,
    version: "rev-ios",
    command: "ios-mcp",
    args: ["serve"],
    env: [],
    headers: [],
    rawConfigs: {
      claude: JSON.stringify({
        command: "ios-mcp",
        args: ["serve"],
      }),
    },
    discoveredFrom: ["claude:/tmp/.mcp.json"],
    createdAt: now,
    updatedAt: now,
  });
  const preset: LibraryPreset = {
    id: "ios-review",
    ownerHostId: "host-a",
    name: "iOS review",
    color: "#4493f8",
    desc: "Review iOS work",
    items: [
      { kind: "skill", assetId: skill.id },
      { kind: "mcp", assetId: "ios-mcp" },
    ],
    createdAt: now,
    updatedAt: now,
  };
  persistLibraryPreset(db, preset);
  return { db, dataDir, preset, skill };
}

function session(
  runtimeAdapter: SessionRecord["runtimeAdapter"],
  items: LibraryPreset["items"],
): SessionRecord {
  return {
    id: `session-${runtimeAdapter}`,
    hostId: "host-a",
    contextId: "context-a",
    runtimeAdapter,
    status: "created",
    title: "Overlay test",
    prompt: "Test the overlay",
    launchOptions: { libraryOverlay: { presetId: "ios-review", items } },
    createdAt: "2026-07-16T00:00:00.000Z",
    updatedAt: "2026-07-16T00:00:00.000Z",
  };
}

describe("session Library overlays", () => {
  test.each([false, true])(
    "clearing runtime credentials handles OAuth locks, shared=%s",
    async (shared) => {
      const { db, dataDir } = fixture();
      const record = session("codex-cli", []);
      await materializeSessionLibraryOverlay({
        db,
        dataDir,
        session: record,
        transport: "codex-app-server",
      });
      const codexHome = sessionLibraryOverlayRuntime(dataDir, record)!.processEnv!.CODEX_HOME!;
      const locks = join(codexHome, "mcp-oauth-locks");
      rmSync(locks, { recursive: true, force: true });
      const sharedLocks = join(dataDir, "shared-locks");
      mkdirSync(sharedLocks);
      writeFileSync(join(sharedLocks, "lock"), "shared lock");
      if (shared) symlinkSync(sharedLocks, locks);
      else mkdirSync(locks);
      clearSessionLibraryOverlay(dataDir, record.id);
      expect(existsSync(locks)).toBe(false);
      expect(readFileSync(join(sharedLocks, "lock"), "utf8")).toBe("shared lock");
    },
  );
  test("clearing credentials also removes generated MCP configuration backups", async () => {
    const { db, dataDir } = fixture();
    const record = session("codex-cli", []);
    await materializeSessionLibraryOverlay({
      db,
      dataDir,
      session: record,
      transport: "codex-app-server",
      additionalMcps: [
        {
          name: "first",
          config: {
            transport: "http",
            url: "http://localhost/first",
            headers: { authorization: "Bearer old-token" },
          },
        },
        { name: "second", config: { transport: "http", url: "http://localhost/second" } },
      ],
    });
    const codexHome = sessionLibraryOverlayRuntime(dataDir, record)!.processEnv!.CODEX_HOME!;
    expect(
      readdirSync(codexHome).some((name) => name.startsWith("config.toml.agent-canvas-backup-")),
    ).toBe(true);
    clearSessionLibraryOverlay(dataDir, record.id);
    expect(readdirSync(codexHome).filter((name) => name.startsWith("config.toml"))).toEqual([]);
  });
  test("refreshing Codex tools preserves provider history and replaces old credentials", async () => {
    const { db, dataDir } = fixture();
    const record = session("codex-cli", []);
    const input = { db, dataDir, session: record, transport: "codex-app-server" as const };
    await materializeSessionLibraryOverlay({
      ...input,
      additionalMcps: [
        {
          name: "old-tool",
          config: {
            transport: "http",
            url: "http://localhost/old",
            headers: { authorization: "Bearer old-token" },
          },
        },
      ],
    });
    const runtime = sessionLibraryOverlayRuntime(dataDir, record)!;
    const codexHome = runtime.processEnv!.CODEX_HOME!;
    const history = join(codexHome, "sessions", "rollout.jsonl");
    mkdirSync(join(codexHome, "sessions"));
    writeFileSync(history, "persisted provider history\n");
    await materializeSessionLibraryOverlay(input);
    expect(existsSync(history)).toBe(true);
    expect(readFileSync(history, "utf8")).toBe("persisted provider history\n");
    expect(readFileSync(join(codexHome, "config.toml"), "utf8")).not.toContain("old-token");
    removeSessionLibraryOverlay(dataDir, record.id);
    expect(existsSync(history)).toBe(true);
    expect(existsSync(join(codexHome, "config.toml"))).toBe(false);
  });
  test("resolves preset references but keeps caller-supplied items as the launch snapshot", async () => {
    const { db, preset } = fixture();
    expect(resolveSessionLibraryOverlay(db, { presetId: preset.id, items: [] })?.items).toEqual(
      preset.items,
    );
    expect(
      resolveSessionLibraryOverlay(db, {
        presetId: preset.id,
        items: [{ kind: "skill", assetId: "managed-review" }],
      })?.items,
    ).toEqual([{ kind: "skill", assetId: "managed-review" }]);
  });

  test("materializes a private Claude plugin containing only selected skills and MCP", async () => {
    const { db, dataDir, preset } = fixture();
    const record = session("claude-code", preset.items);
    await materializeSessionLibraryOverlay({
      db,
      dataDir,
      session: record,
      transport: "claude-sdk",
    });
    const runtime = sessionLibraryOverlayRuntime(dataDir, record)!;
    expect(readFileSync(join(runtime.claudePluginDir!, "skills/review/SKILL.md"), "utf8")).toBe(
      "Use the review skill.\n",
    );
    const mcp = JSON.parse(readFileSync(join(runtime.claudePluginDir!, ".mcp.json"), "utf8"));
    expect(mcp.mcpServers["ios-mcp"].command).toBe("ios-mcp");
    expect(runtime.claudeMcpServers?.["ios-mcp"]?.command).toBe("ios-mcp");
    removeSessionLibraryOverlay(dataDir, record.id);
    expect(existsSync(runtime.root)).toBe(false);
  });

  test("Claude overlays keep a stable MCP namespace across fresh session directories", async () => {
    const { db, dataDir, preset } = fixture();
    const names: string[] = [];
    const directories: string[] = [];
    for (const id of [crypto.randomUUID(), crypto.randomUUID()]) {
      const record = { ...session("claude-code", preset.items), id };
      await materializeSessionLibraryOverlay({
        db,
        dataDir,
        session: record,
        transport: "claude-pty",
      });
      const runtime = sessionLibraryOverlayRuntime(dataDir, record)!;
      directories.push(runtime.claudePluginDir!);
      names.push(
        JSON.parse(
          readFileSync(join(runtime.claudePluginDir!, ".claude-plugin/plugin.json"), "utf8"),
        ).name,
      );
    }
    expect(directories[0]).not.toBe(directories[1]);
    expect(names).toEqual(["agent-canvas-session", "agent-canvas-session"]);
  });

  test("Codex retains host discovery and materializes session additions in its private configuration", async () => {
    const { db, dataDir, preset } = fixture();
    const record = session("codex-cli", preset.items);
    await materializeSessionLibraryOverlay({
      db,
      dataDir,
      session: record,
      transport: "codex-app-server",
    });
    const runtime = sessionLibraryOverlayRuntime(dataDir, record)!;
    expect(runtime.processEnv?.HOME).toBe(join(dataDir, "host-home"));
    expect(Object.keys(runtime.processEnv ?? {}).sort()).toEqual([
      "CODEX_HOME",
      "CODEX_SQLITE_HOME",
      "HOME",
    ]);
    expect(
      readFileSync(join(runtime.processEnv!.CODEX_HOME!, "skills/review/SKILL.md"), "utf8"),
    ).toBe("Use the review skill.\n");
    const config = readFileSync(join(runtime.processEnv!.CODEX_HOME!, "config.toml"), "utf8");
    expect(existsSync(join(runtime.processEnv!.HOME!, ".agents/skills/review"))).toBe(false);
    expect(config).toContain('[mcp_servers."ios-mcp"]');
    expect(config).toContain('command = "ios-mcp"');
  });

  test("Codex inherits host tools, profile overrides and disabled skills without changing host files", async () => {
    const { db, dataDir, preset } = fixture();
    const hostHomeDir = join(dataDir, "host-home");
    const sourceCodexHome = join(dataDir, "profile");
    mkdirSync(join(hostHomeDir, ".codex/skills/review"), { recursive: true });
    mkdirSync(sourceCodexHome, { recursive: true });
    const originalSkill = join(hostHomeDir, ".codex/skills/review/SKILL.md");
    writeFileSync(originalSkill, "Original host review skill.\n");
    const hostConfig =
      '[mcp_servers.inherited]\ncommand = "host-tool"\n[mcp_servers.disabled]\nurl = "http://localhost/disabled"\nenabled = false\n[mcp_servers.overridden]\ncommand = "host-version"\n[[skills.config]]\npath = "/skills/disabled/SKILL.md"\nenabled = false\n';
    writeFileSync(join(hostHomeDir, ".codex/config.toml"), hostConfig);
    writeFileSync(
      join(sourceCodexHome, "config.toml"),
      '[mcp_servers.overridden]\ncommand = "profile-version"\n',
    );
    const record = session("codex-cli", preset.items);
    await materializeSessionLibraryOverlay({
      db,
      dataDir,
      session: record,
      transport: "codex-app-server",
      sourceCodexHome,
      additionalMcps: [{ name: "overridden", config: { command: "session-version" } }],
    });
    const runtime = sessionLibraryOverlayRuntime(dataDir, record)!;
    const home = runtime.processEnv!.CODEX_HOME!;
    const config = Bun.TOML.parse(readFileSync(join(home, "config.toml"), "utf8")) as {
      mcp_servers: Record<string, { command?: string; enabled?: boolean }>;
      skills: { config: Array<{ path: string; enabled: boolean }> };
    };
    expect(config.mcp_servers.inherited.command).toBe("host-tool");
    expect(config.mcp_servers.disabled.enabled).toBe(false);
    expect(config.mcp_servers.overridden.command).toBe("session-version");
    expect(config.mcp_servers["ios-mcp"].command).toBe("ios-mcp");
    expect(config.skills.config).toEqual([{ path: "/skills/disabled/SKILL.md", enabled: false }]);
    expect(readFileSync(join(home, "skills/review/SKILL.md"), "utf8")).toBe(
      "Use the review skill.\n",
    );
    expect(readFileSync(originalSkill, "utf8")).toBe("Original host review skill.\n");
    expect(readFileSync(join(hostHomeDir, ".codex/config.toml"), "utf8")).toBe(hostConfig);
    clearSessionLibraryOverlay(dataDir, record.id);
    expect(existsSync(join(home, "skills"))).toBe(false);
    expect(readFileSync(originalSkill, "utf8")).toBe("Original host review skill.\n");
  });

  test("rejects pinned skill and MCP drift before writing an overlay", async () => {
    const { db, dataDir, skill } = fixture();
    const payload = readManagedSkillPayload(dataDir, skill);
    const definition = getMcpDefinition(db, "ios-mcp")!;
    const exactItems = [
      {
        kind: "skill" as const,
        assetId: skill.id,
        revision: skill.revision,
        digest: pinnedManagedSkillDigest(skill, payload),
      },
      {
        kind: "mcp" as const,
        assetId: definition.id,
        revision: definition.version,
        digest: pinnedMcpDefinitionDigest(definition),
      },
    ];
    await expect(
      materializeSessionLibraryOverlay({
        db,
        dataDir,
        session: session("codex-cli", exactItems),
        transport: "codex-app-server",
      }),
    ).resolves.toBeUndefined();
    await expect(
      materializeSessionLibraryOverlay({
        db,
        dataDir,
        session: session("claude-code", [{ ...exactItems[0]!, revision: "different-revision" }]),
        transport: "claude-sdk",
      }),
    ).rejects.toThrow("revision drifted");
    await expect(
      materializeSessionLibraryOverlay({
        db,
        dataDir,
        session: session("claude-code", [{ ...exactItems[1]!, digest: "b".repeat(64) }]),
        transport: "claude-sdk",
      }),
    ).rejects.toThrow("payload drifted");
  });

  test("rejects an MCP registry mutation between resolution and launch", async () => {
    const { db, dataDir } = fixture();
    const definition = getMcpDefinition(db, "ios-mcp")!;
    const resolvedItem = {
      kind: "mcp" as const,
      assetId: definition.id,
      revision: definition.version,
      digest: pinnedMcpDefinitionDigest(definition),
    };
    persistMcpDefinition(db, {
      ...definition,
      args: [...definition.args, "--drifted-after-resolution"],
      updatedAt: "2026-07-16T00:01:00.000Z",
    });

    await expect(
      materializeSessionLibraryOverlay({
        db,
        dataDir,
        session: session("codex-cli", [resolvedItem]),
        transport: "codex-app-server",
      }),
    ).rejects.toThrow("payload drifted before launch");
  });

  test("shares Codex MCP OAuth locks with isolated session homes", async () => {
    const { db, dataDir } = fixture();
    const actualCodexHome = join(dataDir, "actual-codex-home");
    const locks = join(actualCodexHome, "mcp-oauth-locks");
    mkdirSync(locks, { recursive: true });
    const previous = process.env.CODEX_HOME;
    process.env.CODEX_HOME = actualCodexHome;
    try {
      const record = session("codex-cli", []);
      await materializeSessionLibraryOverlay({
        db,
        dataDir,
        session: record,
        transport: "codex-app-server",
      });
      const runtime = sessionLibraryOverlayRuntime(dataDir, record)!;
      const sharedLocks = join(runtime.processEnv!.CODEX_HOME!, "mcp-oauth-locks");
      expect(lstatSync(sharedLocks).isSymbolicLink()).toBe(true);
      expect(readlinkSync(sharedLocks)).toBe(locks);
    } finally {
      if (previous === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previous;
    }
  });

  test("injects wt CLI and result-schema instructions for supported harnesses", async () => {
    const { db, dataDir } = fixture();
    const claude = session("claude-code", []);
    await materializeSessionLibraryOverlay({
      db,
      dataDir,
      session: claude,
      transport: "claude-pty",
      wtPath: "/usr/local/bin/wt",
    });
    const claudeRuntime = sessionLibraryOverlayRuntime(dataDir, claude)!;
    const claudeSkill = readFileSync(
      join(claudeRuntime.claudePluginDir!, "skills/wt-worktrees/SKILL.md"),
      "utf8",
    );
    expect(claudeSkill).toContain("wt setup --json");
    expect(claudeSkill).toContain('"setupErrors"');
    removeSessionLibraryOverlay(dataDir, claude.id);

    const codex = session("codex-cli", []);
    await materializeSessionLibraryOverlay({
      db,
      dataDir,
      session: codex,
      transport: "codex-app-server",
      wtPath: "/usr/local/bin/wt",
    });
    const codexRuntime = sessionLibraryOverlayRuntime(dataDir, codex)!;
    const codexSkill = readFileSync(
      join(codexRuntime.processEnv!.CODEX_HOME!, "skills/wt-worktrees/SKILL.md"),
      "utf8",
    );
    expect(codexSkill).toContain(".wt/worktrees.json");
    expect(codexSkill).toContain("approved, trusted repository scope");
  });

  test("injects a live grant only into the private session overlay", async () => {
    const { db, dataDir } = fixture();
    persistMcpDefinition(db, {
      id: "agent-canvas-postgresql-live",
      name: "agent-canvas-postgresql-live",
      desc: "Session-scoped PostgreSQL",
      transport: "http",
      source: "local",
      repo: null,
      version: "rev-live",
      url: "http://127.0.0.1:4127/mcp/integrations/postgresql-live",
      args: [],
      env: [],
      headers: [],
      rawConfigs: {
        codex: 'url = "http://127.0.0.1:4127/mcp/integrations/postgresql-live"\ntype = "http"',
      },
      discoveredFrom: [],
      createdAt: "2026-07-16T00:00:00.000Z",
      updatedAt: "2026-07-16T00:00:00.000Z",
    });
    const record = session("codex-cli", [{ kind: "mcp", assetId: "agent-canvas-postgresql-live" }]);
    await materializeSessionLibraryOverlay({
      db,
      dataDir,
      session: record,
      transport: "codex-app-server",
      mcpHeaderOverrides: {
        "agent-canvas-postgresql-live": { authorization: "Bearer ephemeral-grant" },
      },
    });
    const runtime = sessionLibraryOverlayRuntime(dataDir, record)!;
    const config = readFileSync(join(runtime.processEnv!.CODEX_HOME!, "config.toml"), "utf8");
    expect(config).toContain('authorization = "Bearer ephemeral-grant"');
    expect(config).not.toContain("args = []");
    expect(
      JSON.stringify(
        db
          .prepare("SELECT * FROM library_mcp_definitions WHERE id = ?")
          .get("agent-canvas-postgresql-live"),
      ),
    ).not.toContain("ephemeral-grant");
    removeSessionLibraryOverlay(dataDir, record.id);
    expect(existsSync(join(runtime.root, "codex-home", "config.toml"))).toBe(false);
    expect(existsSync(join(runtime.root, "codex-storage.json"))).toBe(true);
  });

  test("injects daemon-owned agent orchestration only into a private overlay", async () => {
    const { db, dataDir } = fixture();
    const record = session("codex-cli", []);
    await materializeSessionLibraryOverlay({
      db,
      dataDir,
      session: record,
      transport: "codex-app-server",
      additionalMcps: [
        {
          name: "agent-canvas",
          config: {
            url: "http://127.0.0.1:4127/mcp/agent-canvas",
            headers: { authorization: "Bearer private-agent-capability" },
          },
        },
      ],
      agentSessionCapability: {
        daemonUrl: "http://127.0.0.1:4127",
        token: "private-agent-capability",
      },
      wtPath: "/usr/local/bin/wt",
    });
    const runtime = sessionLibraryOverlayRuntime(dataDir, record)!;
    const configPath = join(runtime.processEnv!.CODEX_HOME!, "config.toml");
    const config = readFileSync(configPath, "utf8");
    expect(config).toContain('[mcp_servers."agent-canvas"]');
    expect(config).toContain('authorization = "Bearer private-agent-capability"');
    expect(runtime.processEnv).toMatchObject({
      AGENT_CANVAS_DAEMON_URL: "http://127.0.0.1:4127",
      AGENT_CANVAS_SESSION_CAPABILITY: "private-agent-capability",
      AGENT_CANVAS_WT_PATH: "/usr/local/bin/wt",
    });
    expect(statSync(join(runtime.root, "agent-session-environment.json")).mode & 0o777).toBe(0o600);
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(db.prepare("SELECT * FROM library_mcp_definitions").all())).not.toContain(
      "private-agent-capability",
    );
  });

  for (const transport of ["opencode-sdk"] as const) {
    test(`materializes private generic MCP and skills for ${transport} without Codex home`, async () => {
      const { db, dataDir, preset } = fixture();
      const record = session("codex-cli", preset.items);
      await materializeSessionLibraryOverlay({
        db,
        dataDir,
        session: record,
        transport,
        wtPath: "",
        additionalMcps: [
          {
            name: "agent-canvas",
            config: {
              url: "http://127.0.0.1:4127/mcp/agent-canvas",
              headers: { authorization: "Bearer private-agent-capability" },
            },
          },
        ],
        agentSessionCapability: {
          daemonUrl: "http://127.0.0.1:4127",
          token: "private-agent-capability",
        },
      });
      const runtime = sessionLibraryOverlayRuntime(dataDir, record)!;
      expect(runtime.harness).toBe("generic");
      expect(runtime.genericMcpServers?.["ios-mcp"]?.command).toBe("ios-mcp");
      expect(runtime.genericMcpServers?.["agent-canvas"]?.headers?.authorization).toBe(
        "Bearer private-agent-capability",
      );
      expect(runtime.processEnv?.HOME).toBeUndefined();
      expect(runtime.processEnv?.CODEX_HOME).toBeUndefined();
      expect(runtime.processEnv?.AGENT_CANVAS_SKILLS_DIR).toBe(runtime.skillsDirectory);
      expect(readFileSync(join(runtime.skillsDirectory!, "review", "SKILL.md"), "utf8")).toContain(
        "Use the review skill",
      );
      expect(statSync(join(runtime.root, "generic-mcps.json")).mode & 0o777).toBe(0o600);
      expect(statSync(runtime.root).mode & 0o777).toBe(0o700);
      expect(JSON.stringify(record)).not.toContain("private-agent-capability");
      expect(
        JSON.stringify(db.prepare("SELECT * FROM library_mcp_definitions").all()),
      ).not.toContain("private-agent-capability");
    });
  }
  test("duplicate MCP names cannot replace a selected or daemon-owned server", async () => {
    const { db, dataDir, preset } = fixture();
    await expect(
      materializeSessionLibraryOverlay({
        db,
        dataDir,
        session: session("codex-cli", preset.items),
        transport: "opencode-sdk",
        additionalMcps: [{ name: "ios-mcp", config: { command: "other" } }],
      }),
    ).rejects.toThrow("duplicate MCP server names");
  });
});

test("Codex overlay cleanup retains only stable transcript links and never loses native history", async () => {
  const { db, dataDir } = fixture();
  const record = session("codex-cli", []);
  const sourceCodexHome = join(dataDir, "shared-codex");
  mkdirSync(join(sourceCodexHome, "sessions"), { recursive: true });
  writeFileSync(join(sourceCodexHome, "sessions", "rollout.jsonl"), "native history");
  writeFileSync(join(sourceCodexHome, "auth.json"), "private auth");
  await materializeSessionLibraryOverlay({
    db,
    dataDir,
    session: record,
    transport: "codex-app-server",
    sourceCodexHome,
  });
  const home = sessionLibraryOverlayRuntime(dataDir, record)!.processEnv!.CODEX_HOME!;
  removeSessionLibraryOverlay(dataDir, record.id);
  expect(readFileSync(join(home, "sessions", "rollout.jsonl"), "utf8")).toBe("native history");
  expect(existsSync(join(home, "auth.json"))).toBe(false);
  expect(existsSync(join(home, "config.toml"))).toBe(false);
  await materializeSessionLibraryOverlay({
    db,
    dataDir,
    session: record,
    transport: "codex-app-server",
    sourceCodexHome,
  });
  expect(readFileSync(join(home, "sessions", "rollout.jsonl"), "utf8")).toBe("native history");
  expect(readlinkSync(join(home, "auth.json"))).toBe(join(sourceCodexHome, "auth.json"));
});

test("legacy Codex overlay SQLite history stays pinned through cleanup and compatible-account rematerialization", async () => {
  const { db, dataDir } = fixture();
  const record = session("codex-cli", []);
  const shared = join(dataDir, "persistent"),
    account = join(dataDir, "account"),
    otherAccount = join(dataDir, "other-account");
  for (const path of [shared, account, otherAccount]) mkdirSync(path, { recursive: true });
  await materializeSessionLibraryOverlay({
    db,
    dataDir,
    session: record,
    transport: "codex-app-server",
    sourceCodexHome: account,
    sourceCodexSharedHome: shared,
    sourceCodexSqliteHome: shared,
  });
  const runtime = sessionLibraryOverlayRuntime(dataDir, record)!;
  const home = runtime.processEnv!.CODEX_HOME!;
  // Reconstruct the pre-fix state: no storage metadata, native DBs local to overlay.
  rmSync(join(runtime.root, "codex-storage.json"));
  writeFileSync(join(home, "thread_history_1.sqlite"), "native-db");
  rmSync(join(home, "sessions"));
  mkdirSync(join(home, "sessions"));
  writeFileSync(join(home, "sessions", "legacy-rollout.jsonl"), "native-transcript");
  writeFileSync(join(home, "thread_history_1.sqlite-wal"), "uncheckpointed-history");
  rmSync(join(home, "session_index.jsonl"));
  writeFileSync(join(home, "session_index.jsonl"), "legacy-index");
  await materializeSessionLibraryOverlay({
    db,
    dataDir,
    session: record,
    transport: "codex-app-server",
    sourceCodexHome: account,
    sourceCodexSharedHome: shared,
    sourceCodexSqliteHome: shared,
  });
  expect(sessionLibraryOverlayRuntime(dataDir, record)!.processEnv!.CODEX_SQLITE_HOME).toBe(home);
  removeSessionLibraryOverlay(dataDir, record.id);
  expect(readFileSync(join(home, "sessions", "legacy-rollout.jsonl"), "utf8")).toBe(
    "native-transcript",
  );
  expect(readFileSync(join(home, "thread_history_1.sqlite-wal"), "utf8")).toBe(
    "uncheckpointed-history",
  );
  expect(readFileSync(join(home, "session_index.jsonl"), "utf8")).toBe("legacy-index");
  expect(existsSync(join(home, "config.toml"))).toBe(false);
  await materializeSessionLibraryOverlay({
    db,
    dataDir,
    session: record,
    transport: "codex-app-server",
    sourceCodexHome: otherAccount,
    sourceCodexSharedHome: shared,
    sourceCodexSqliteHome: shared,
  });
  expect(sessionLibraryOverlayRuntime(dataDir, record)!.processEnv!.CODEX_SQLITE_HOME).toBe(home);
  expect(readFileSync(join(home, "thread_history_1.sqlite"), "utf8")).toBe("native-db");
  await expect(
    materializeSessionLibraryOverlay({
      db,
      dataDir,
      session: record,
      transport: "codex-app-server",
      sourceCodexHome: otherAccount,
      sourceCodexSharedHome: shared,
      sourceCodexSqliteHome: join(dataDir, "different-store"),
    }),
  ).rejects.toThrow("pinned to another storage");
  expect(readFileSync(join(home, "sessions", "legacy-rollout.jsonl"), "utf8")).toBe(
    "native-transcript",
  );
  expect(readFileSync(join(home, "thread_history_1.sqlite-wal"), "utf8")).toBe(
    "uncheckpointed-history",
  );
});
