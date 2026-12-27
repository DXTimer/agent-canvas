import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readdirSync, statSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { HostRecord } from "@agent-canvas/shared";
import { httpError } from "../http";
import type { FetchSignedJson } from "../hosts/fleet-fan-out";
import manifest from "../../../skills-manager-adapter/upstream.json";

export const skillsManagerCommands = new Set([
  ...manifest.commands,
  "__capabilities",
  "__events",
  "__browse",
  "__catalog",
  "__legacy_preview",
  "__legacy_document",
  "__adopt_legacy",
]);
export const skillsManagerReadCommand = (command: string) =>
  command !== "__adopt_legacy" &&
  /^(get_|check_|fetch_|search_|log_startup_event$|backup_device_name$|slugify_skill_names$|__)/.test(
    command,
  );

type Event = { sequence: number; event: string; payload: unknown };
export class SkillsManagerProcess {
  private child?: ChildProcessWithoutNullStreams;
  private closed = false;
  private next = 1;
  private pending = new Map<
    number,
    {
      resolve(value: unknown): void;
      reject(error: Error): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private events: Event[] = [];
  private sequence = 0;
  constructor(
    readonly dataDir: string,
    readonly executable?: string,
  ) {}
  private start() {
    if (this.closed) throw httpError(503, "The skill service is stopping.");
    if (this.child) return this.child;
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
    const binary =
      this.executable ??
      process.env.AGENT_CANVAS_SKILLS_HOST ??
      [
        join(dirname(process.execPath), "agent-canvas-skills-host"),
        join(root, "packages/skills-manager-host/target/release/agent-canvas-skills-host"),
        join(root, "packages/skills-manager-host/target/debug/agent-canvas-skills-host"),
      ].find(existsSync);
    if (!binary || !existsSync(binary))
      throw httpError(
        503,
        "Skills Manager is not installed on this host. Build or update this host's Agent Canvas runtime.",
      );
    const child = spawn(binary, [this.dataDir], { stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    child.stderr.on("data", (chunk) => process.stderr.write(`[skills-manager] ${chunk}`));
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      try {
        const message = JSON.parse(line);
        const pending = this.pending.get(message.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(message.id);
        if (message.ok) pending.resolve(message.value);
        else pending.reject(httpError(400, String(message.error)));
      } catch {
        /* Native logs never become successful command responses. */
      }
    });
    const failed = () => {
      if (this.child !== child) return;
      this.child = undefined;
      for (const item of this.pending.values()) {
        clearTimeout(item.timer);
        item.reject(
          httpError(
            503,
            "The selected host's skill service stopped. Refresh before retrying an operation.",
          ),
        );
      }
      this.pending.clear();
      lines.close();
    };
    child.stdin.on("error", failed);
    child.once("exit", failed);
    child.once("error", failed);
    return child;
  }
  async invoke(command: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const child = this.start();
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          httpError(
            504,
            "Skill operation timed out. Its outcome is unknown; refresh the selected host before retrying.",
          ),
        );
      }, 120_000);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ id, command, args })}\n`, (error) => {
        if (error) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(httpError(503, "The selected host's skill service is unavailable."));
        }
      });
    });
  }
  async poll(after: number) {
    const incoming = (await this.invoke("__events")) as Array<{ event: string; payload: unknown }>;
    for (const event of incoming) this.events.push({ ...event, sequence: ++this.sequence });
    this.events = this.events.slice(-4096);
    return { cursor: this.sequence, events: this.events.filter((event) => event.sequence > after) };
  }
  async close() {
    this.closed = true;
    const child = this.child;
    if (!child) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => child.kill(), 5_000);
      child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      child.stdin.end();
    });
  }
}

export type SkillsManagerService = ReturnType<typeof createSkillsManagerService>;
export function createSkillsManagerService(options: {
  hostId: string;
  dataDir: string;
  listHosts(): HostRecord[];
  fetchSignedJson: FetchSignedJson;
  assertLocalWritable(): void;
  assertHostWritable(host: HostRecord): void;
  executable?: string;
  beforeInvoke?: (engine: SkillsManagerProcess) => Promise<void>;
  legacyPreview?: () => unknown;
  legacyDocument?: (assetId: string, file: string) => unknown;
  adoptLegacy?: (engine: SkillsManagerProcess, revision: string) => Promise<unknown>;
  afterMutation?: (engine: SkillsManagerProcess) => Promise<void>;
}) {
  const engine = new SkillsManagerProcess(
    join(options.dataDir, "library", "skills-manager"),
    options.executable,
  );
  return {
    hostId: options.hostId,
    async invoke(hostId: string, command: string, args: Record<string, unknown> = {}) {
      if (!hostId || !skillsManagerCommands.has(command))
        throw httpError(400, "Unknown skills host or command.");
      const read = skillsManagerReadCommand(command);
      if (hostId !== options.hostId) {
        const host = options.listHosts().find((host) => host.id === hostId);
        if (!host || host.pairing?.state !== "paired")
          throw httpError(503, "The selected host is disconnected.");
        if (!read) options.assertHostWritable(host);
        try {
          return await options.fetchSignedJson(
            host,
            `${host.address}/api/skills-manager/hosts/${encodeURIComponent(hostId)}/invoke`,
            125_000,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ command, args }),
            },
          );
        } catch (error) {
          if (
            error instanceof TypeError ||
            (error instanceof Error &&
              /timeout|timed out|fetch failed|ECONN|socket|unreachable|unable to connect|network/i.test(
                error.message,
              ))
          )
            throw httpError(
              503,
              "The selected host is disconnected. Refresh before retrying; an interrupted operation may have completed.",
            );
          throw error;
        }
      }
      if (!read) options.assertLocalWritable();
      if (
        command === "set_settings" &&
        ["show_tray_icon", "close_action", "minimize_to_tray", "start_minimized"].includes(
          String(args.key),
        )
      )
        throw httpError(409, "Application lifecycle settings are managed by Agent Canvas.");
      if (command === "__events") return engine.poll(Number(args.after) || 0);
      if (command === "__browse") {
        const path = resolve(
          typeof args.path === "string" && args.path
            ? args.path.replace(/^~(?=\/|$)/, homedir())
            : homedir(),
        );
        if (!statSync(path).isDirectory())
          throw httpError(400, "Choose a directory on the selected host.");
        const entries = readdirSync(path, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() || args.files === true)
          .slice(0, 500)
          .map((entry) => ({
            name: entry.name,
            path: join(path, entry.name),
            directory: entry.isDirectory(),
          }));
        return { path, parent: dirname(path), entries };
      }
      if (command === "__legacy_document")
        return options.legacyDocument?.(
          String(args.assetId ?? ""),
          String(args.file ?? "SKILL.md"),
        );
      if (command === "__legacy_preview") return options.legacyPreview?.() ?? { skills: [] };
      if (command === "__adopt_legacy") {
        const result = await options.adoptLegacy?.(engine, String(args.revision ?? ""));
        await options.afterMutation?.(engine);
        return result;
      }
      await options.beforeInvoke?.(engine);
      const controlSkill =
        command === "install_git" &&
        args.repoUrl ===
          "https://github.com/xingkongliang/skills-manager/tree/main/skills/manage-skills";
      const value = await engine.invoke(controlSkill ? "__install_control_skill" : command, args);
      if (command === "export_logs_zip") {
        const result = value as { zip_path: string };
        const exports = resolve(options.dataDir, "library/skills-manager/exports");
        if (
          !resolve(result.zip_path).startsWith(exports + "/") ||
          statSync(result.zip_path).size > 32 * 1024 * 1024
        )
          throw httpError(400, "Log archive is unavailable for download.");
        return {
          ...result,
          download: {
            name: result.zip_path.split("/").at(-1),
            base64: readFileSync(result.zip_path).toString("base64"),
          },
        };
      }
      if (!read || command === "get_managed_skills") await options.afterMutation?.(engine);
      return value;
    },
    close: () => engine.close(),
    engine,
  };
}
