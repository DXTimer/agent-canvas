import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
  SourceControlHostKind,
  SourceControlRepository,
} from "../../../shared/src/source-control";
import type { SourceControlCredentials } from "./service";

const exec = promisify(execFile);
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};

/** Discover registered authorities only; never return or log stored credentials. */
export function discoverConfiguredSourceControlHosts(): Record<string, SourceControlHostKind> {
  const hosts: Record<string, SourceControlHostKind> = {};
  const configRoot = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  const add = (host: unknown, kind: SourceControlHostKind) => {
    if (typeof host !== "string") return;
    try {
      const url = new URL(host.includes("://") ? host : `https://${host}`);
      if (url.protocol === "https:" && url.pathname === "/") hosts[url.host.toLowerCase()] ??= kind;
    } catch {
      /* Ignore invalid account records. */
    }
  };
  const yaml = (path: string) => {
    try {
      return object(Bun.YAML.parse(readFileSync(path, "utf8")));
    } catch {
      return {};
    }
  };
  for (const host of Object.keys(
    yaml(join(process.env.GH_CONFIG_DIR || join(configRoot, "gh"), "hosts.yml")),
  ))
    add(host, "github");
  for (const host of Object.keys(
    object(
      yaml(join(process.env.GLAB_CONFIG_DIR || join(configRoot, "glab-cli"), "config.yml")).hosts,
    ),
  ))
    add(host, "gitlab");
  const tea = yaml(process.env.TEA_CONFIG || join(configRoot, "tea", "config.yml"));
  for (const login of Array.isArray(tea.logins) ? tea.logins : []) add(object(login).url, "gitea");
  const paths =
    process.platform === "darwin"
      ? ["forgejo-cli.forgejo-cli", "Cyborus.forgejo-cli"].map((name) =>
          join(homedir(), "Library", "Application Support", name, "keys.json"),
        )
      : [
          join(
            process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
            "forgejo-cli",
            "keys.json",
          ),
        ];
  for (const path of paths) {
    try {
      for (const host of Object.keys(object(object(JSON.parse(readFileSync(path, "utf8"))).hosts)))
        add(host, "forgejo");
    } catch {
      /* An absent CLI does not disable other adapters. */
    }
  }
  return hosts;
}
async function command(name: string, args: string[], includeStderr = false) {
  try {
    const environment: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1", CLICOLOR: "0" };
    if (name === "glab" || name === "gh")
      for (const key of [
        "GITHUB_TOKEN",
        "GH_TOKEN",
        "GH_ENTERPRISE_TOKEN",
        "GITHUB_ENTERPRISE_TOKEN",
        "GLAB_TOKEN",
        "GITLAB_TOKEN",
      ])
        delete environment[key];
    const result = await exec(name, args, {
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 256_000,
      env: environment,
    });
    return (includeStderr ? `${result.stdout}\n${result.stderr}` : result.stdout).trim();
  } catch {
    return undefined;
  } // Never surface CLI output: it can contain credentials.
}

/** Resolves only credentials explicitly associated with the requested authority. */
export function createOwningHostCredentialResolver() {
  return async (
    reference: SourceControlRepository,
  ): Promise<SourceControlCredentials | undefined> => {
    const { kind, host } = reference;
    if (kind === "github") {
      const token =
        host === "github.com" ? process.env.GITHUB_TOKEN || process.env.GH_TOKEN : undefined;
      const resolved = token || (await command("gh", ["auth", "token", "--hostname", host]));
      return resolved ? { token: resolved.trim() } : undefined;
    }
    if (kind === "gitlab") {
      const token =
        host === (process.env.GITLAB_HOST || "gitlab.com")
          ? process.env.GITLAB_TOKEN || process.env.GLAB_TOKEN
          : undefined;
      if (token) return { token };
      // auth status reads both secure keyring and config storage in current glab.
      const status = await command(
        "glab",
        ["auth", "status", "--hostname", host, "--show-token"],
        true,
      );
      const resolved = /Token:\s*([^\s]+)/i.exec(status ?? "")?.[1];
      return resolved && !resolved.includes("*") ? { token: resolved } : undefined;
    }
    if (kind === "bitbucket" && host === "bitbucket.org" && process.env.BITBUCKET_TOKEN)
      return {
        token: process.env.BITBUCKET_TOKEN,
        ...(process.env.BITBUCKET_USERNAME
          ? { scheme: "basic", username: process.env.BITBUCKET_USERNAME }
          : {}),
      };
    if (kind === "azure-devops" && host === "dev.azure.com") {
      if (process.env.AZURE_DEVOPS_EXT_PAT)
        return { token: process.env.AZURE_DEVOPS_EXT_PAT, scheme: "basic" };
      const token = await command("az", [
        "account",
        "get-access-token",
        "--resource",
        "499b84ac-1321-427f-aa17-267ca6975798",
        "--query",
        "accessToken",
        "--output",
        "tsv",
      ]);
      return token ? { token } : undefined;
    }
    if (kind === "forgejo" || kind === "gitea") {
      const keysPaths =
        process.platform === "darwin"
          ? ["forgejo-cli.forgejo-cli", "Cyborus.forgejo-cli"].map((name) =>
              join(homedir(), "Library", "Application Support", name, "keys.json"),
            )
          : [
              join(
                process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
                "forgejo-cli",
                "keys.json",
              ),
            ];
      for (const path of keysPaths) {
        try {
          const keys = object(JSON.parse(await readFile(path, "utf8")));
          if (!object(object(keys.hosts)[host]).token) continue;
          if ((await command("fj", ["--host", `https://${host}`, "whoami"])) === undefined)
            continue;
          const refreshed = object(JSON.parse(await readFile(path, "utf8")));
          const token = object(object(refreshed.hosts)[host]).token;
          if (typeof token === "string" && token) return { token };
        } catch {
          /* Fall through to tea when fj has no matching usable login. */
        }
      }
      for (const path of [
        process.env.TEA_CONFIG,
        join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "tea", "config.yml"),
      ].filter((path): path is string => Boolean(path))) {
        try {
          const config = object(Bun.YAML.parse(await readFile(path, "utf8")));
          const logins = Array.isArray(config.logins)
            ? config.logins.map(object).filter((login) => {
                try {
                  return new URL(String(login.url)).origin === `https://${host}`;
                } catch {
                  return false;
                }
              })
            : [];
          const selected =
            logins.length === 1 ? logins[0] : logins.find((login) => login.default === true);
          if (typeof selected?.token === "string" && selected.token)
            return { token: selected.token };
        } catch {
          /* Missing or unsupported config is an unauthenticated host. */
        }
      }
    }
    return undefined;
  };
}
