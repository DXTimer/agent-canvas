import { linkCodexSessionState } from "./provider-runtime/codex-app-server/codex-home-layout";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  lstatSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, isAbsolute } from "node:path";
import type {
  LibraryAssetRef,
  ProviderTransport,
  SessionLibraryOverlay,
  SessionRecord,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import { createMcpSecretResolver, materializeMcpDefinition } from "../library/mcp-definitions";
import { InfisicalHostRuntime } from "../secrets/infisical-host-runtime";
import { writeCodexMcpEntry } from "../library/mcp-config-writes";
import { discoverCodexMcpFile, type McpServerConfig } from "../library/mcp-config";
import { getLibraryPreset, type CompositionDatabase } from "../library/composition-store";
import { listManagedSkills, type ManagedSkillDatabase } from "../library/managed-skill-store";
import { readManagedSkillPayload } from "../library/managed-skill-files";
import { getMcpDefinition, type McpRegistryDatabase } from "../library/mcp-registry-store";
import {
  pinnedManagedSkillDigest,
  pinnedMcpDefinitionDigest,
} from "../library/pinned-asset-digest";
import { commandPath } from "../system/commands";
import { WT_WORKTREE_SKILL, WT_WORKTREE_SKILL_NAME } from "./wt-worktree-skill";
import { projectEnvironmentEnrollment } from "../secrets/project-environment-enrollment";
import environmentSkill from "../secrets/skills/agent-canvas-environments/SKILL.md" with { type: "text" };

type OverlayDatabase = CompositionDatabase & ManagedSkillDatabase & McpRegistryDatabase;

export type SessionLibraryOverlayRuntime = {
  root: string;
  harness: "claude" | "codex" | "generic";
  workflowAuthoring?: boolean;
  genericMcpServers?: Record<string, McpServerConfig>;
  skillsDirectory?: string;
  claudePluginDir?: string;
  claudeMcpServers?: Record<string, McpServerConfig>;
  processEnv?: NodeJS.ProcessEnv;
};

type AgentSessionCapabilityEnvironment = {
  daemonUrl: string;
  token: string;
};

function overlayRoot(dataDir: string, sessionId: string) {
  return join(dataDir, "runtime", "library-overlays", sessionId);
}

function safeLeaf(name: string, label: string) {
  const trimmed = name.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || /[\\/]/.test(trimmed)) {
    throw httpError(400, `Unsafe ${label} name: ${name}`);
  }
  return trimmed;
}

function uniqueItems(items: LibraryAssetRef[]) {
  const seen = new Map<string, LibraryAssetRef>();
  return items.filter((item) => {
    const key = `${item.kind}:${item.assetId}`;
    const previous = seen.get(key);
    if (previous) {
      if (previous.revision !== item.revision || previous.digest !== item.digest) {
        throw httpError(409, `Conflicting pinned Library asset references: ${key}`);
      }
      return false;
    }
    seen.set(key, item);
    return true;
  });
}

export function resolveSessionLibraryOverlay(
  db: OverlayDatabase,
  request?: SessionLibraryOverlay,
): SessionLibraryOverlay | undefined {
  if (!request) return undefined;
  const preset = request.presetId ? getLibraryPreset(db, request.presetId) : undefined;
  if (request.presetId && !preset && !request.items.length) {
    throw httpError(404, `Unknown Library preset: ${request.presetId}`);
  }
  const items = uniqueItems(request.items.length ? request.items : (preset?.items ?? []));
  if (!items.length) throw httpError(400, "A session Library overlay must include an asset.");
  return { presetId: request.presetId, items };
}

export function sessionLibraryOverlayRuntime(
  dataDir: string,
  session: SessionRecord,
): SessionLibraryOverlayRuntime | undefined {
  if (!session.launchOptions?.libraryOverlay) return undefined;
  const root = overlayRoot(dataDir, session.id);
  const processEnv = readAgentSessionEnvironment(root);
  const genericPath = join(root, "generic-mcps.json");
  if (existsSync(genericPath)) {
    const document = JSON.parse(readFileSync(genericPath, "utf8")) as {
      mcpServers: Record<string, McpServerConfig>;
    };
    const skillsDirectory = join(root, "skills");
    return {
      root,
      harness: "generic",
      genericMcpServers: document.mcpServers,
      skillsDirectory,
      processEnv: { ...processEnv, AGENT_CANVAS_SKILLS_DIR: skillsDirectory },
    };
  }
  if (session.runtimeAdapter !== "claude-code" && session.runtimeAdapter !== "codex-cli") {
    throw new Error("The private generic Library overlay is unavailable.");
  }
  if (session.runtimeAdapter === "claude-code") {
    const claudePluginDir = join(root, "plugin");
    const mcpPath = join(claudePluginDir, ".mcp.json");
    let claudeMcpServers: Record<string, McpServerConfig> | undefined;
    if (existsSync(mcpPath)) {
      const document = JSON.parse(readFileSync(mcpPath, "utf8")) as {
        mcpServers?: Record<string, McpServerConfig>;
      };
      claudeMcpServers = document.mcpServers;
    }
    return { root, harness: "claude", claudePluginDir, claudeMcpServers, processEnv };
  }
  const homeMarker = join(root, "codex-process-home");
  const processHome = existsSync(homeMarker)
    ? readFileSync(homeMarker, "utf8").trim()
    : join(root, "home");
  if (!isAbsolute(processHome)) throw new Error("The Codex session home is invalid.");
  const codexHome = join(root, "codex-home");
  const codexStorage = readCodexStorage(root);
  const sqliteHome =
    codexStorage?.sqliteHome ??
    (existsSync(codexHome) &&
    readdirSync(codexHome).some(
      (entry) => nativeSqliteFile(entry) && !lstatSync(join(codexHome, entry)).isSymbolicLink(),
    )
      ? resolve(codexHome)
      : undefined);
  return {
    root,
    harness: "codex",
    workflowAuthoring: existsSync(join(root, "workflow-authoring-scope")),
    processEnv: {
      ...processEnv,
      HOME: processHome,
      CODEX_HOME: codexHome,
      ...(sqliteHome ? { CODEX_SQLITE_HOME: sqliteHome } : {}),
    },
  };
}

function readAgentSessionEnvironment(root: string): NodeJS.ProcessEnv | undefined {
  const path = join(root, "agent-session-environment.json");
  if (!existsSync(path)) return undefined;
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (
      typeof value.AGENT_CANVAS_DAEMON_URL !== "string" ||
      typeof value.AGENT_CANVAS_SESSION_CAPABILITY !== "string" ||
      !/^[A-Za-z0-9_-]{20,256}$/.test(value.AGENT_CANVAS_SESSION_CAPABILITY) ||
      (value.AGENT_CANVAS_WT_PATH !== undefined &&
        (typeof value.AGENT_CANVAS_WT_PATH !== "string" ||
          !value.AGENT_CANVAS_WT_PATH.startsWith("/")))
    ) {
      throw new Error("invalid");
    }
    return {
      AGENT_CANVAS_DAEMON_URL: value.AGENT_CANVAS_DAEMON_URL,
      AGENT_CANVAS_SESSION_CAPABILITY: value.AGENT_CANVAS_SESSION_CAPABILITY,
      ...(typeof value.AGENT_CANVAS_WT_PATH === "string"
        ? { AGENT_CANVAS_WT_PATH: value.AGENT_CANVAS_WT_PATH }
        : {}),
    };
  } catch {
    throw new Error("The private Agent Canvas session environment is invalid.");
  }
}

function writePrivateFile(path: string, content: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, content, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function writeSkills({
  dataDir,
  db,
  items,
  skillsRoot,
}: {
  dataDir: string;
  db: OverlayDatabase;
  items: LibraryAssetRef[];
  skillsRoot: string;
}) {
  const assets = new Map(listManagedSkills(db).map((asset) => [asset.id, asset]));
  const names = new Map<string, string>();
  for (const item of items) {
    if (item.kind !== "skill") continue;
    const asset = assets.get(item.assetId);
    if (!asset) throw httpError(409, `Managed skill is unavailable on this host: ${item.assetId}`);
    const nameKey = safeLeaf(asset.name, "skill").normalize("NFC").toLowerCase();
    if (names.has(nameKey) && names.get(nameKey) !== asset.id)
      throw httpError(
        409,
        `Two selected skill versions use the name ${asset.name}. Choose one before starting the session.`,
      );
    names.set(nameKey, asset.id);
    const payload = readManagedSkillPayload(dataDir, asset);
    if (item.revision && item.revision !== asset.revision) {
      throw httpError(409, `Managed skill revision drifted before launch: ${item.assetId}`);
    }
    if (item.digest && item.digest !== pinnedManagedSkillDigest(asset, payload)) {
      throw httpError(409, `Managed skill payload drifted before launch: ${item.assetId}`);
    }
    const target = join(skillsRoot, safeLeaf(asset.name, "skill"));
    for (const file of payload.files) {
      writePrivateFile(join(target, file.path), Buffer.from(file.content, "base64"));
    }
  }
}

function writeHostToolSkills(skillsRoot: string, wtPath?: string, managedEnvironment = false) {
  if (wtPath)
    writePrivateFile(join(skillsRoot, WT_WORKTREE_SKILL_NAME, "SKILL.md"), WT_WORKTREE_SKILL);
  if (managedEnvironment)
    writePrivateFile(join(skillsRoot, "agent-canvas-environments", "SKILL.md"), environmentSkill);
}

async function selectedMcpConfigs(
  db: OverlayDatabase,
  items: LibraryAssetRef[],
  harness: "claude" | "codex",
  runtime: Pick<InfisicalHostRuntime, "list">,
  headerOverrides: Record<string, Record<string, string>> = {},
) {
  const resolve = createMcpSecretResolver(runtime);
  return Promise.all(
    items
      .filter((item) => item.kind === "mcp")
      .map(async (item) => {
        const definition = getMcpDefinition(db, item.assetId);
        if (!definition)
          throw httpError(409, `MCP definition is unavailable on this host: ${item.assetId}`);
        if (item.revision && item.revision !== definition.version) {
          throw httpError(409, `MCP definition version drifted before launch: ${item.assetId}`);
        }
        if (item.digest && item.digest !== pinnedMcpDefinitionDigest(definition)) {
          throw httpError(409, `MCP definition payload drifted before launch: ${item.assetId}`);
        }
        const config = await materializeMcpDefinition(definition, harness, resolve);
        const headers = headerOverrides[definition.id];
        if (headers) config.headers = { ...(config.headers ?? {}), ...headers };
        return {
          name: safeLeaf(definition.name, "MCP server"),
          config,
        };
      }),
  );
}

function materializeClaudeOverlay(
  db: OverlayDatabase,
  dataDir: string,
  session: SessionRecord,
  items: LibraryAssetRef[],
  mcps: Array<{ name: string; config: McpServerConfig }>,
  wtPath?: string,
  managedEnvironment = false,
) {
  const pluginDir = join(overlayRoot(dataDir, session.id), "plugin");
  mkdirSync(pluginDir, { recursive: true, mode: 0o700 });
  writePrivateFile(
    join(pluginDir, ".claude-plugin", "plugin.json"),
    `${JSON.stringify(
      {
        // Claude namespaces plugin MCPs by manifest name. Keep that identity
        // stable so native OAuth sign-ins survive the next session's overlay.
        name: "agent-canvas-session",
        version: "1.0.0",
        description: "Private Agent Canvas Library overlay for one session.",
      },
      null,
      2,
    )}\n`,
  );
  writeSkills({ dataDir, db, items, skillsRoot: join(pluginDir, "skills") });
  writeHostToolSkills(join(pluginDir, "skills"), wtPath, managedEnvironment);
  if (mcps.length) {
    writePrivateFile(
      join(pluginDir, ".mcp.json"),
      `${JSON.stringify({ mcpServers: Object.fromEntries(mcps.map((mcp) => [mcp.name, mcp.config])) }, null, 2)}\n`,
    );
  }
}

function tomlString(value: string) {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

type CodexStorage = {
  version: 1;
  sharedHome: string;
  selectedSqliteHome: string;
  sqliteHome: string;
  legacyOverlay: boolean;
};
const nativeSqliteFile = (name: string) =>
  /^[A-Za-z][A-Za-z0-9_]*\.sqlite(?:-wal|-shm|-journal)?$/.test(name);
function readCodexStorage(root: string): CodexStorage | undefined {
  const path = join(root, "codex-storage.json");
  if (!existsSync(path)) return;
  const value = JSON.parse(readFileSync(path, "utf8")) as CodexStorage;
  if (
    value.version !== 1 ||
    typeof value.legacyOverlay !== "boolean" ||
    ![value.sharedHome, value.selectedSqliteHome, value.sqliteHome].every(
      (entry) => typeof entry === "string" && isAbsolute(entry),
    )
  )
    throw new Error("Invalid private Codex storage metadata; native history was preserved.");
  if (!value.legacyOverlay && value.sqliteHome !== value.selectedSqliteHome)
    throw new Error("Invalid Codex SQLite location; native history was preserved.");
  if (value.legacyOverlay && value.sqliteHome !== resolve(join(root, "codex-home")))
    throw new Error("Invalid legacy Codex SQLite location; native history was preserved.");
  return value;
}
function prepareCodexStorage(
  root: string,
  sharedHome: string,
  selectedSqliteHome: string,
): CodexStorage {
  const existing = readCodexStorage(root);
  if (existing) {
    if (
      existing.sharedHome !== resolve(sharedHome) ||
      existing.selectedSqliteHome !== resolve(selectedSqliteHome)
    )
      throw new Error(
        "Codex native history is pinned to another storage location. Restore the original provider storage settings or migrate the idle native history explicitly; no databases were moved.",
      );
    return existing;
  }
  const overlayHome = join(root, "codex-home");
  const legacyOverlay =
    existsSync(overlayHome) &&
    readdirSync(overlayHome).some(
      (name) => nativeSqliteFile(name) && !lstatSync(join(overlayHome, name)).isSymbolicLink(),
    );
  const value: CodexStorage = {
    version: 1,
    sharedHome: resolve(sharedHome),
    selectedSqliteHome: resolve(selectedSqliteHome),
    sqliteHome: legacyOverlay ? resolve(overlayHome) : resolve(selectedSqliteHome),
    legacyOverlay,
  };
  mkdirSync(value.sqliteHome, { recursive: true, mode: 0o700 });
  writePrivateFile(join(root, "codex-storage.json"), JSON.stringify(value));
  return value;
}

function materializeCodexOverlay(
  db: OverlayDatabase,
  dataDir: string,
  session: SessionRecord,
  items: LibraryAssetRef[],
  mcps: Array<{ name: string; config: McpServerConfig }>,
  wtPath?: string,
  sourceCodexHome?: string,
  sourceCodexSharedHome?: string,
  sourceCodexSqliteHome?: string,
  managedEnvironment = false,
  hostHomeDir = homedir(),
) {
  const root = overlayRoot(dataDir, session.id);
  const processHome = join(root, "home");
  const codexHome = join(root, "codex-home");
  mkdirSync(processHome, { recursive: true, mode: 0o700 });
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  const actualCodexHome = sourceCodexHome ?? process.env.CODEX_HOME ?? join(hostHomeDir, ".codex");
  const authoring = mcps.some(
    (mcp) =>
      "url" in mcp.config &&
      typeof mcp.config.url === "string" &&
      mcp.config.url.endsWith("/mcp/workflow-authoring"),
  );
  prepareCodexStorage(
    root,
    sourceCodexSharedHome ?? actualCodexHome,
    sourceCodexSqliteHome ?? actualCodexHome,
  );
  // Normal sessions retain live host/repository discovery. Session additions
  // belong in the private CODEX_HOME, never in the user's global skills root.
  const skillsRoot = authoring ? join(processHome, ".agents", "skills") : join(codexHome, "skills");
  mkdirSync(skillsRoot, { recursive: true, mode: 0o700 });
  writeSkills({ dataDir, db, items, skillsRoot });
  if (!authoring) writeHostToolSkills(skillsRoot, wtPath, managedEnvironment);
  if (authoring) writePrivateFile(join(root, "workflow-authoring-scope"), "1");

  const configPath = join(codexHome, "config.toml");
  writePrivateFile(
    configPath,
    authoring
      ? `web_search = "disabled"\n[features]\nshell_tool = false\nunified_exec = false\napps = false\nplugins = false\nbrowser_use = false\ncomputer_use = false\nin_app_browser = false\nmulti_agent = false\nimage_generation = false\nworkspace_dependencies = false\nskill_search = false\nskip_host_skill_discovery = true\ndefault_mode_request_user_input = true\n`
      : "",
  );
  if (!authoring) {
    writePrivateFile(join(root, "codex-process-home"), resolve(hostHomeDir));
    // Profiles can add or override host defaults; an explicit session MCP is
    // applied last. Keep credentials in the same private files as before.
    const inheritedHomes = new Set([
      join(hostHomeDir, ".codex"),
      sourceCodexSharedHome ?? actualCodexHome,
      actualCodexHome,
    ]);
    const skillSettings = new Map<string, boolean | undefined>();
    for (const home of inheritedHomes) {
      const sourceConfig = join(home, "config.toml");
      if (!existsSync(sourceConfig)) continue;
      const settings = Bun.TOML.parse(readFileSync(sourceConfig, "utf8")) as {
        skills?: { config?: Array<{ path: string; enabled?: boolean }> };
      };
      for (const skill of settings.skills?.config ?? []) {
        if (typeof skill.path !== "string") throw new Error("Invalid host skill configuration.");
        const path = isAbsolute(skill.path) ? skill.path : resolve(home, skill.path);
        skillSettings.set(path, skill.enabled);
      }
    }
    writePrivateFile(
      configPath,
      [...skillSettings]
        .map(
          ([path, enabled]) =>
            `[[skills.config]]\npath = ${tomlString(path)}\n${typeof enabled === "boolean" ? `enabled = ${enabled}\n` : ""}`,
        )
        .join("\n"),
    );
    for (const home of inheritedHomes) {
      for (const mcp of discoverCodexMcpFile(join(home, "config.toml"), "global")) {
        writeCodexMcpEntry(configPath, mcp.name, mcp.config);
      }
    }
    for (const home of [...inheritedHomes].reverse()) {
      // Retain older host skill installations alongside ~/.agents/skills.
      const legacySkills = join(home, "skills");
      if (existsSync(legacySkills)) {
        for (const entry of readdirSync(legacySkills)) {
          if (entry.startsWith(".") || existsSync(join(skillsRoot, entry))) continue;
          symlinkSync(join(legacySkills, entry), join(skillsRoot, entry));
        }
      }
    }
  }
  for (const mcp of mcps) {
    writeCodexMcpEntry(configPath, mcp.name, mcp.config);
    chmodSync(configPath, 0o600);
  }

  if (sourceCodexHome) linkCodexSessionState(codexHome, sourceCodexHome);
  const authSource = join(actualCodexHome, "auth.json");
  const authTarget = join(codexHome, "auth.json");
  if (existsSync(authSource) && !existsSync(authTarget)) symlinkSync(authSource, authTarget);
  const oauthLocksSource = join(actualCodexHome, "mcp-oauth-locks");
  const oauthLocksTarget = join(codexHome, "mcp-oauth-locks");
  if (existsSync(oauthLocksSource) && !existsSync(oauthLocksTarget)) {
    symlinkSync(oauthLocksSource, oauthLocksTarget);
  }
}

export async function materializeSessionLibraryOverlay({
  db,
  dataDir,
  session,
  transport,
  mcpHeaderOverrides,
  additionalMcps = [],
  agentSessionCapability,
  wtPath = commandPath("wt"),
  secretRuntime = new InfisicalHostRuntime(),
  sourceCodexHome,
  sourceCodexSharedHome,
  sourceCodexSqliteHome,
  hostHomeDir,
}: {
  db: OverlayDatabase;
  dataDir: string;
  session: SessionRecord;
  transport: ProviderTransport;
  /** Effective account home selected by the persisted provider instance. */
  sourceCodexHome?: string;
  sourceCodexSharedHome?: string;
  sourceCodexSqliteHome?: string;
  /** Owning host's home; explicit in filesystem-isolated tests. */
  hostHomeDir?: string;
  /** Ephemeral values written only into this session's private runtime overlay. */
  mcpHeaderOverrides?: Record<string, Record<string, string>>;
  /** Ephemeral daemon-owned MCPs injected only into this session overlay. */
  additionalMcps?: Array<{ name: string; config: McpServerConfig }>;
  agentSessionCapability?: AgentSessionCapabilityEnvironment;
  /** Resolved host wt binary. Empty disables the built-in wt instruction skill. */
  wtPath?: string;
  secretRuntime?: Pick<InfisicalHostRuntime, "list">;
}) {
  if (session.launchOptions?.libraryOverlayError)
    throw new Error(session.launchOptions.libraryOverlayError);
  const overlay = session.launchOptions?.libraryOverlay;
  if (!overlay) return;
  // Consult the current local context, not a stale/relocated session snapshot.
  // This setting is nonsecret, host-local, and never inferred from repo files.
  const context = db
    .prepare("SELECT path FROM filesystem_contexts WHERE id = ? AND host_id = ?")
    .get(session.contextId, session.hostId) as { path: string } | undefined;
  const managedEnvironment = context
    ? (await projectEnvironmentEnrollment(context.path)).provider === "infisical"
    : false;
  const generic = transport === "opencode-sdk";
  if (
    !generic &&
    session.runtimeAdapter === "claude-code" &&
    !["claude-pty", "claude-sdk"].includes(transport)
  ) {
    throw httpError(400, `Session Library overlays are not supported by ${transport}.`);
  }
  if (
    !generic &&
    session.runtimeAdapter === "codex-cli" &&
    !["codex-pty", "codex-app-server"].includes(transport)
  ) {
    throw httpError(400, `Session Library overlays are not supported by ${transport}.`);
  }
  const mcps = [
    ...(await selectedMcpConfigs(
      db,
      overlay.items,
      generic || session.runtimeAdapter === "claude-code" ? "claude" : "codex",
      secretRuntime,
      mcpHeaderOverrides,
    )),
    ...additionalMcps.map((mcp) => ({ ...mcp, name: safeLeaf(mcp.name, "MCP server") })),
  ];
  if (new Set(mcps.map((mcp) => mcp.name)).size !== mcps.length) {
    throw httpError(409, "A session cannot contain duplicate MCP server names.");
  }
  const root = overlayRoot(dataDir, session.id);
  removeSessionLibraryOverlay(dataDir, session.id);
  try {
    if (agentSessionCapability) {
      if (!/^[A-Za-z0-9_-]{20,256}$/.test(agentSessionCapability.token)) {
        throw httpError(400, "The agent session capability is invalid.");
      }
      writePrivateFile(
        join(root, "agent-session-environment.json"),
        `${JSON.stringify({
          AGENT_CANVAS_DAEMON_URL: agentSessionCapability.daemonUrl,
          AGENT_CANVAS_SESSION_CAPABILITY: agentSessionCapability.token,
          ...(wtPath ? { AGENT_CANVAS_WT_PATH: wtPath } : {}),
        })}\n`,
      );
    }
    if (generic) {
      const skillsRoot = join(root, "skills");
      mkdirSync(skillsRoot, { recursive: true, mode: 0o700 });
      writePrivateFile(
        join(root, "generic-mcps.json"),
        `${JSON.stringify({
          mcpServers: Object.fromEntries(mcps.map(({ name, config }) => [name, config])),
        })}\n`,
      );
      writeSkills({ dataDir, db, items: overlay.items, skillsRoot });
      writeHostToolSkills(skillsRoot, wtPath, managedEnvironment);
    } else if (session.runtimeAdapter === "claude-code") {
      materializeClaudeOverlay(
        db,
        dataDir,
        session,
        overlay.items,
        mcps,
        wtPath,
        managedEnvironment,
      );
    } else {
      materializeCodexOverlay(
        db,
        dataDir,
        session,
        overlay.items,
        mcps,
        wtPath,
        sourceCodexHome,
        sourceCodexSharedHome,
        sourceCodexSqliteHome,
        managedEnvironment,
        hostHomeDir,
      );
    }
  } catch (error) {
    removeSessionLibraryOverlay(dataDir, session.id);
    throw error;
  }
}

export function removeSessionLibraryOverlay(dataDir: string, sessionId: string) {
  const root = overlayRoot(dataDir, sessionId),
    codexHome = join(root, "codex-home");
  const retained = ["sessions", "archived_sessions"].filter((entry) => {
    try {
      const stat = lstatSync(join(codexHome, entry));
      return stat.isSymbolicLink() || stat.isDirectory();
    } catch {
      return false;
    }
  });
  // Older app-servers may have written their entire native history into this
  // private overlay. Preserve the SQLite family intact, including WAL/SHM.
  if (existsSync(codexHome))
    retained.push(
      ...readdirSync(codexHome).filter(
        (entry) => nativeSqliteFile(entry) || entry === "session_index.jsonl",
      ),
    );
  if (!retained.length && !existsSync(join(root, "codex-storage.json"))) {
    rmSync(root, { recursive: true, force: true });
    return;
  }
  // Native Codex indexes may retain an absolute rollout path through this home.
  // Preserve native transcripts/storage; credentials, MCP config, skills and env go away.
  for (const entry of readdirSync(root))
    if (entry !== "codex-home" && entry !== "codex-storage.json")
      rmSync(join(root, entry), { recursive: true, force: true });
  for (const entry of readdirSync(codexHome))
    if (!retained.includes(entry)) rmSync(join(codexHome, entry), { recursive: true, force: true });
}

/** Remove generated tools and credentials, retaining Codex's durable resume state. */
export function clearSessionLibraryOverlay(dataDir: string, sessionId: string) {
  const root = overlayRoot(dataDir, sessionId);
  if (!existsSync(root)) return;
  for (const entry of readdirSync(root)) {
    if (entry !== "codex-home") rmSync(join(root, entry), { recursive: true, force: true });
  }
  const codexHome = join(root, "codex-home");
  if (!existsSync(codexHome)) return;
  for (const entry of readdirSync(codexHome)) {
    if (
      ["config.toml", "auth.json", "mcp-oauth-locks", "skills"].includes(entry) ||
      entry.startsWith("config.toml.agent-canvas-backup-")
    ) {
      rmSync(join(codexHome, entry), { recursive: true, force: true });
    }
  }
}
