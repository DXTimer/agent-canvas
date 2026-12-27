import { readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { CodexRuntimeInstallation, CodexRuntimeSource } from "@agent-canvas/shared";
import { discoverCommandPathAsync } from "../system/commands";
import { probeCodex, runFile, compareCodexVersions, resolveCodexExecutable } from "./probe";

export async function discoverCodexRuntimes(
  directory: string,
  explicitPaths: string[] = [],
  platform = process.platform,
  home = homedir(),
  dependencies: {
    applicationRoots?: string[];
    indexedBundles?: () => Promise<string[]>;
    cliPaths?: string[];
    probe?: typeof probeCodex;
  } = {},
) {
  const candidates: { path: string; source: CodexRuntimeSource; bundle?: string }[] = [];
  if (platform === "darwin") {
    const apps = new Set<string>();
    for (const root of dependencies.applicationRoots ?? [
      "/Applications",
      join(home, "Applications"),
    ]) {
      for (const entry of await readdir(root).catch(() => []))
        if (entry.endsWith(".app")) apps.add(join(root, entry));
    }
    const indexed = dependencies.indexedBundles
      ? { stdout: (await dependencies.indexedBundles()).join("\n") }
      : await runFile("/usr/bin/mdfind", ["kMDItemCFBundleIdentifier == 'com.openai.codex'"], {
          timeout: 3000,
          maxBuffer: 65536,
        }).catch(() => ({ stdout: "" }));
    for (const app of indexed.stdout.trim().split("\n")) if (app.endsWith(".app")) apps.add(app);
    for (const app of apps) {
      const plist = await runFile(
        "/usr/bin/plutil",
        ["-extract", "CFBundleIdentifier", "raw", "-o", "-", join(app, "Contents/Info.plist")],
        { timeout: 3000, maxBuffer: 4096 },
      ).catch(() => ({ stdout: "" }));
      if (plist.stdout.trim() !== "com.openai.codex") continue;
      for (const relative of [
        "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
        "Contents/Resources/codex-cli/bin/codex",
        "Contents/Resources/codex",
      ])
        candidates.push({ path: join(app, relative), source: "desktop", bundle: app });
    }
  }
  const discovered = dependencies.cliPaths ? "" : await discoverCommandPathAsync("codex");
  const loginPath = dependencies.cliPaths
    ? { stdout: "" }
    : await runFile("/usr/bin/env", ["sh", "-lc", "printf '%s' \"$PATH\""], {
        timeout: 3000,
        maxBuffer: 65536,
      }).catch(() => ({ stdout: "" }));
  const paths = new Set(
    [
      ...(dependencies.cliPaths ? "" : (process.env.PATH ?? "")).split(":"),
      ...loginPath.stdout.split(":"),
    ].filter((path) => path.startsWith("/")),
  );
  for (const path of [
    ...(dependencies.cliPaths ?? [
      ...[...paths].map((path) => join(path, "codex")),
      join(home, ".local/bin/codex"),
      "/opt/homebrew/bin/codex",
      "/usr/local/bin/codex",
      "/usr/bin/codex",
      discovered,
    ]),
    ...explicitPaths,
  ])
    if (path) candidates.push({ path, source: "external" });
  for (const version of await readdir(join(directory, "releases")).catch(() => [])) {
    try {
      const metadata = JSON.parse(
        await readFile(join(directory, "releases", version, "runtime.json"), "utf8"),
      ) as { executable: string };
      if (
        metadata.executable &&
        !metadata.executable.startsWith("/") &&
        !metadata.executable.split("/").includes("..")
      )
        candidates.push({
          path: join(directory, "releases", version, metadata.executable),
          source: "managed",
        });
    } catch {
      /* A staging/partial directory is not an installation. */
    }
  }
  const result: CodexRuntimeInstallation[] = [];
  const seen = new Set<string>();
  const bundles = new Map<string, CodexRuntimeInstallation>();
  // Bounded, sequential probes avoid a burst of app-server processes at boot.
  for (const { path, source, bundle } of candidates) {
    try {
      if (bundle && bundles.get(bundle)?.usable) continue;
      const canonical = await resolveCodexExecutable(path, platform);
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      // Bundle layout and npm's native payload can change during an update.
      // Persist the logical installation, while each generation identifies its actual binary.
      const origin = bundle ?? path;
      const installationKey =
        source === "managed" ? undefined : join(await realpath(dirname(origin)), basename(origin));
      const item = await (dependencies.probe ?? probeCodex)(canonical, source, installationKey);
      if (bundle) {
        if (!bundles.has(bundle) || item.usable) bundles.set(bundle, item);
      } else result.push(item);
    } catch {
      /* Missing executable candidates are expected. */
    }
  }
  return [...bundles.values(), ...result].sort(
    (a, b) =>
      ({ desktop: 0, external: 1, managed: 2 })[a.source] -
        { desktop: 0, external: 1, managed: 2 }[b.source] ||
      compareCodexVersions(b.version, a.version),
  );
}
