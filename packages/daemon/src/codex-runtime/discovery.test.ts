import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { discoverCodexRuntimes } from "./discovery";
import { resolveCodexExecutable, sha256File } from "./probe";
import type { CodexRuntimeInstallation, CodexRuntimeSource } from "@agent-canvas/shared";

// Discovery contract fixtures; real provider acceptance is recorded separately.
const probe = async (
  path: string,
  source: CodexRuntimeSource,
  installationKey?: string,
): Promise<CodexRuntimeInstallation> => ({
  id: createHash("sha256")
    .update(installationKey ?? path)
    .digest("hex")
    .slice(0, 24),
  source,
  executable: await realpath(path),
  version: "0.160.0",
  fingerprint: "fixture",
  generation: "fixture",
  usable: true,
});
async function executable(path: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "discovery unit fixture");
}
test("npm discovery fingerprints the native payload even when the launcher stays unchanged", async () => {
  const root = await mkdtemp(join(tmpdir(), "canvas-npm-runtime-"));
  try {
    const packageRoot = join(root, "node_modules/@openai/codex");
    const launcher = join(packageRoot, "bin/codex.js");
    await executable(launcher);
    await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: "@openai/codex" }));
    const native = join(packageRoot, "vendor/aarch64-unknown-linux-musl/bin/codex");
    await executable(native);
    const resolved = await resolveCodexExecutable(launcher, "linux", "arm64");
    expect(resolved).toBe(await realpath(native));
    const launcherFingerprint = await sha256File(launcher);
    const before = await sha256File(resolved);
    await writeFile(native, "replacement native runtime; launcher unchanged");
    expect(await sha256File(await resolveCodexExecutable(launcher, "linux", "arm64"))).not.toBe(
      before,
    );
    expect(await sha256File(launcher)).toBe(launcherFingerprint);
    const legacy = join(packageRoot, "vendor/x86_64-apple-darwin/codex/codex");
    await executable(legacy);
    expect(await resolveCodexExecutable(launcher, "darwin", "x64")).toBe(await realpath(legacy));
    await writeFile(
      join(packageRoot, "package.json"),
      JSON.stringify({ name: "example-unrelated" }),
    );
    expect(await resolveCodexExecutable(launcher, "linux", "arm64")).toBe(await realpath(launcher));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test.skipIf(process.platform !== "darwin")(
  "bundle metadata identifies nested and legacy installs and ignores names",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "canvas-codex-discovery-"));
    try {
      const apps = join(root, "apps"),
        managed = join(root, "managed"),
        external = join(root, "cli");
      const nested = join(apps, "ChatGPT.app"),
        legacy = join(apps, "Unusual Name.app"),
        decoy = join(apps, "Codex.app");
      for (const [app, id] of [
        [nested, "com.openai.codex"],
        [legacy, "com.openai.codex"],
        [decoy, "example.unrelated"],
      ]) {
        await mkdir(join(app!, "Contents"), { recursive: true });
        await writeFile(
          join(app!, "Contents/Info.plist"),
          `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string></dict></plist>`,
        );
      }
      const native = join(nested, "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex");
      await executable(native);
      await executable(join(nested, "Contents/Resources/codex-cli/bin/codex"));
      await executable(join(legacy, "Contents/Resources/codex"));
      await executable(join(decoy, "Contents/Resources/codex"));
      await executable(external);
      const alias = join(root, "alias");
      await symlink(external, alias);
      const items = await discoverCodexRuntimes(
        managed,
        [native, alias, join(root, "missing")],
        "darwin",
        root,
        {
          applicationRoots: [apps],
          indexedBundles: async () => [nested],
          cliPaths: [external],
          probe,
        },
      );
      expect(items.filter((item) => item.source === "desktop")).toHaveLength(2);
      expect(items.filter((item) => item.source === "external")).toHaveLength(1);
      expect(items.some((item) => item.executable.includes("Codex.app/Contents/Resources"))).toBe(
        false,
      );
      const canonicalNested = await realpath(nested);
      expect(items[0]?.source).toBe("desktop");
      expect(items.find((item) => item.executable.startsWith(canonicalNested))?.executable).toBe(
        await realpath(native),
      );
      const oldLegacy = items.find((item) => item.executable.includes("Unusual Name.app"))!;
      await rm(join(legacy, "Contents/Resources/codex"));
      const upgraded = join(
        legacy,
        "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
      );
      await executable(upgraded);
      const after = await discoverCodexRuntimes(managed, [], "darwin", root, {
        applicationRoots: [apps],
        indexedBundles: async () => [],
        cliPaths: [external],
        probe,
      });
      expect(after.find((item) => item.id === oldLegacy.id)?.executable).toBe(
        await realpath(upgraded),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
test("CLI identity survives an updated symlink target and duplicate explicit profile paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "canvas-cli-owner-"));
  try {
    const cli = join(root, "codex"),
      old = join(root, "native-old"),
      replacement = join(root, "native-new");
    await executable(old);
    await executable(replacement);
    await symlink(old, cli);
    const before = await discoverCodexRuntimes(root, [], "linux", root, { cliPaths: [cli], probe });
    await rm(cli);
    await symlink(replacement, cli);
    const after = await discoverCodexRuntimes(root, [replacement], "linux", root, {
      cliPaths: [cli],
      probe,
    });
    expect(after).toHaveLength(1);
    expect(after[0]?.id).toBe(before[0]?.id);
    expect(after[0]?.executable).toBe(await realpath(replacement));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("Linux inventory finds CLI and managed runtimes while excluding partial receipts", async () => {
  const root = await mkdtemp(join(tmpdir(), "canvas-codex-linux-discovery-"));
  try {
    const cli = join(root, "cli/codex"),
      managed = join(root, "releases/0.160.0-linux");
    await executable(cli);
    await executable(join(managed, "bin/codex"));
    await writeFile(join(managed, "runtime.json"), JSON.stringify({ executable: "bin/codex" }));
    const broken = join(root, "releases/broken");
    await mkdir(broken);
    await writeFile(join(broken, "runtime.json"), JSON.stringify({ executable: "../../outside" }));
    const items = await discoverCodexRuntimes(root, [], "linux", root, { cliPaths: [cli], probe });
    expect(items.map((item) => item.source)).toEqual(["external", "managed"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
