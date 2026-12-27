import { spawnSync } from "node:child_process";
import { mkdirSync, copyFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
export function buildSkillsManagerRuntime({ root, destination, target = "bun", release = true }) {
  const parts = target.split("-");
  const os = target === "bun" ? process.platform : parts[1];
  const arch = target === "bun" ? process.arch : parts[2];
  const platform = {
    darwin: "apple-darwin",
    linux: "unknown-linux-gnu",
    windows: "pc-windows-msvc",
    win32: "pc-windows-msvc",
  }[os];
  const cpu = { arm64: "aarch64", aarch64: "aarch64", x64: "x86_64", x86_64: "x86_64" }[arch];
  if (!platform || !cpu) throw new Error(`Unsupported Skills Manager runtime target: ${target}`);
  const triple = `${cpu}-${platform}`;
  const cross =
    (os !== process.platform && !(os === "windows" && process.platform === "win32")) ||
    arch !== process.arch;
  const args = [
    "build",
    "--locked",
    "--manifest-path",
    join(root, "packages/skills-manager-host/Cargo.toml"),
    ...(release ? ["--release"] : []),
    ...(cross ? ["--target", triple] : []),
  ];
  const built = spawnSync("cargo", args, { cwd: root, stdio: "inherit" });
  if (built.status !== 0)
    throw new Error(
      `Skills Manager build for ${triple} failed. Install its Rust target and native cross toolchain, or build the release on that host architecture.`,
    );
  const directory = join(
    root,
    "packages/skills-manager-host/target",
    ...(cross ? [triple] : []),
    release ? "release" : "debug",
  );
  const suffix = platform.startsWith("pc-windows") ? ".exe" : "";
  mkdirSync(destination, { recursive: true });
  for (const name of ["agent-canvas-skills-host", "skills-manager-cli"])
    copyFileSync(join(directory, name + suffix), join(destination, name + suffix));
  copyFileSync(
    join(root, "third_party/skills-manager/LICENSE"),
    join(destination, "skills-manager-LICENSE"),
  );
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(import.meta.dirname, "..");
  buildSkillsManagerRuntime({
    root,
    destination: resolve(process.argv[3] ?? join(root, "dist")),
    target: process.argv[2] ?? "bun",
  });
}
