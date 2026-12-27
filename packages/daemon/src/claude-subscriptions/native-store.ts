import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { rm } from "node:fs/promises";
import { readObject, withDirectoryLock, writeObject } from "./files";

export type ClaudeOAuth = {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scopes: string[];
  subscriptionType: string;
  rateLimitTier?: string;
};
export type ClaudeAccountSecret = {
  oauth: ClaudeOAuth;
  identity: Record<string, unknown>;
  /** Recover a committed refresh if applying it to the native store failed. */
  predecessorFingerprint?: string;
};

export function parseOAuth(value: unknown): ClaudeOAuth {
  const o = value as Partial<ClaudeOAuth> | null;
  if (
    !o ||
    typeof o.accessToken !== "string" ||
    !o.accessToken ||
    typeof o.refreshToken !== "string" ||
    !o.refreshToken ||
    typeof o.expiresAt !== "number" ||
    !Number.isFinite(o.expiresAt) ||
    typeof o.subscriptionType !== "string" ||
    !o.subscriptionType ||
    !Array.isArray(o.scopes) ||
    !o.scopes.every((s) => typeof s === "string") ||
    !o.scopes.includes("user:profile")
  )
    throw new Error(
      "A normal Claude subscription login is required. Sign in with Claude Code first.",
    );
  return o as ClaudeOAuth;
}

export function credentialFingerprint(oauth: ClaudeOAuth) {
  return createHash("sha256").update(oauth.accessToken).digest("hex");
}

export interface ClaudeCredentialStore {
  locked<T>(work: () => Promise<T>): Promise<T>;
  readNative(): Promise<ClaudeOAuth | undefined>;
  readSsh(): Promise<ClaudeOAuth | undefined>;
  activate(secret: ClaudeAccountSecret): Promise<void>;
  save(id: string, secret: ClaudeAccountSecret): Promise<void>;
  load(id: string): Promise<ClaudeAccountSecret | undefined>;
  remove(id: string): Promise<void>;
}

/** All subprocess output is private. Errors intentionally exclude stderr/stdout. */
function security(args: string[], input?: string): Promise<{ code: number; text: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("/usr/bin/security", args, { stdio: ["pipe", "pipe", "pipe"] });
    const buffers: Buffer[] = [];
    let length = 0;
    const timeout = setTimeout(() => child.kill("SIGKILL"), 8_000);
    child.stdout.on("data", (data: Buffer) => {
      length += data.length;
      if (length > 1024 * 1024) child.kill("SIGKILL");
      else buffers.push(data);
    });
    child.stderr.resume();
    child.stdin.on("error", () => {});
    child.once("error", () => {
      clearTimeout(timeout);
      reject(new Error("macOS Keychain is unavailable."));
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      resolvePromise({ code: code ?? -1, text: Buffer.concat(buffers).toString("utf8").trim() });
    });
    child.stdin.end(input);
  });
}

export class NativeClaudeCredentialStore implements ClaudeCredentialStore {
  readonly configDirectory: string;
  readonly configFile: string;
  readonly nativeService: string;
  private readonly username: string;
  private readonly vaultDirectory: string;
  constructor(
    private readonly options: {
      hostId: string;
      home?: string;
      platform?: string;
      configDirectory?: string;
    },
  ) {
    const home = options.home ?? homedir();
    this.configDirectory = options.configDirectory
      ? resolve(options.configDirectory)
      : join(home, ".claude");
    this.configFile = options.configDirectory
      ? join(this.configDirectory, ".claude.json")
      : join(home, ".claude.json");
    this.nativeService =
      "Claude Code-credentials" +
      (options.configDirectory
        ? `-${createHash("sha256").update(this.configDirectory).digest("hex").slice(0, 8)}`
        : "");
    this.username = userInfo().username;
    // Keep file-based secrets out of portable daemon backups.
    this.vaultDirectory = join(
      home,
      ".local",
      "share",
      "agent-canvas",
      "claude-subscriptions",
      options.hostId,
    );
  }
  private get mac() {
    return (this.options.platform ?? process.platform) === "darwin";
  }
  private service(id: string) {
    if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("Invalid subscription account ID.");
    return `Agent Canvas Claude ${this.options.hostId} ${id}`;
  }
  locked<T>(work: () => Promise<T>) {
    return withDirectoryLock(join(this.configDirectory, ".oauth_refresh.lock"), () =>
      withDirectoryLock(`${this.configDirectory}.lock`, work),
    );
  }
  private async keychainRead(service: string): Promise<Record<string, unknown> | undefined> {
    const result = await security([
      "find-generic-password",
      "-s",
      service,
      "-a",
      this.username,
      "-w",
    ]);
    if (result.code === 44) return undefined;
    if (result.code !== 0)
      throw new Error(
        "Claude's macOS Keychain is not accessible. Run the Agent Canvas host app in the logged-in desktop session.",
      );
    try {
      const value = JSON.parse(result.text);
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
      return value;
    } catch {
      throw new Error("Claude's Keychain entry is not valid account data.");
    }
  }
  private async keychainWrite(service: string, value: unknown) {
    const quote = (v: string) => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
    const command = `add-generic-password -U -s ${quote(service)} -a ${quote(this.username)} -w ${quote(JSON.stringify(value))}\n`;
    // security -i silently truncates long lines. Fail before mutation, never put
    // a secret in argv as a fallback. This limit includes quoting overhead.
    if (Buffer.byteLength(command) > 4032)
      throw new Error(
        "Claude's Keychain entry is too large for a safe account update. The existing login was left intact.",
      );
    const result = await security(["-i"], command);
    if (
      result.code !== 0 ||
      JSON.stringify(await this.keychainRead(service)) !== JSON.stringify(value)
    )
      throw new Error("Could not verify the Claude Keychain update.");
  }
  private async document() {
    if (this.mac)
      return (
        (await this.keychainRead(this.nativeService)) ??
        (await readObject(join(this.configDirectory, ".credentials.json"))) ??
        {}
      );
    return (await readObject(join(this.configDirectory, ".credentials.json"))) ?? {};
  }
  async readNative() {
    const doc = await this.document();
    return doc.claudeAiOauth ? parseOAuth(doc.claudeAiOauth) : undefined;
  }
  async readSsh() {
    const doc = await readObject(join(this.configDirectory, ".credentials.json"));
    return doc?.claudeAiOauth ? parseOAuth(doc.claudeAiOauth) : undefined;
  }
  /** Caller holds credential locks. Preserve current MCP OAuth and all settings. */
  async activate(secret: ClaudeAccountSecret) {
    const doc = await this.document();
    const next = { ...doc, claudeAiOauth: parseOAuth(secret.oauth) };
    await withDirectoryLock(`${this.configFile}.lock`, async () => {
      const config = (await readObject(this.configFile)) ?? {};
      if (config.primaryApiKey)
        throw new Error(
          "Claude has an API-key login configured. Use a subscription login before switching accounts.",
        );
      if (this.mac) await this.keychainWrite(this.nativeService, next);
      else await writeObject(join(this.configDirectory, ".credentials.json"), next);
      await writeObject(this.configFile, { ...config, oauthAccount: secret.identity });
      // macOS refreshes only its Keychain. Do not leave a second rotating token
      // family in the SSH fallback; retain unrelated MCP/plugin credentials.
      if (this.mac) {
        const fallback = await readObject(join(this.configDirectory, ".credentials.json"));
        const fallbackOAuth = fallback?.claudeAiOauth as ClaudeOAuth | undefined;
        const previousOAuth = doc.claudeAiOauth as ClaudeOAuth | undefined;
        if (
          fallback &&
          fallbackOAuth &&
          (fallbackOAuth.accessToken === secret.oauth.accessToken ||
            fallbackOAuth.accessToken === previousOAuth?.accessToken)
        ) {
          delete fallback.claudeAiOauth;
          await writeObject(join(this.configDirectory, ".credentials.json"), fallback);
        }
      }
    });
  }
  async save(id: string, secret: ClaudeAccountSecret) {
    const service = this.service(id);
    parseOAuth(secret.oauth);
    if (this.mac) await this.keychainWrite(service, secret);
    else await writeObject(join(this.vaultDirectory, `${id}.json`), secret);
  }
  async load(id: string): Promise<ClaudeAccountSecret | undefined> {
    const service = this.service(id);
    const value = this.mac
      ? await this.keychainRead(service)
      : await readObject(join(this.vaultDirectory, `${id}.json`));
    if (!value) return undefined;
    const oauth = parseOAuth(value.oauth);
    if (!value.identity || typeof value.identity !== "object")
      throw new Error("Saved Claude account identity is missing.");
    return {
      oauth,
      identity: value.identity as Record<string, unknown>,
      ...(typeof value.predecessorFingerprint === "string" &&
      /^[a-f0-9]{64}$/.test(value.predecessorFingerprint)
        ? { predecessorFingerprint: value.predecessorFingerprint }
        : {}),
    };
  }
  async remove(id: string) {
    const service = this.service(id);
    if (this.mac) {
      const result = await security([
        "delete-generic-password",
        "-s",
        service,
        "-a",
        this.username,
      ]);
      if (result.code !== 0 && result.code !== 44)
        throw new Error("Could not remove the saved Claude login.");
    } else await rm(join(this.vaultDirectory, `${id}.json`), { force: true });
  }
}
