import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { resolve, relative, join } from "node:path";
import { createHash } from "node:crypto";

const root = resolve(import.meta.dir, "..");
const desktop = join(root, "packages/desktop");
const runtime = join(desktop, "runtime");
const host = join(root, "macos/AgentCanvasHost");
const version = JSON.parse(readFileSync(join(desktop, "package.json"), "utf8")).version;
const tauriVersion = JSON.parse(
  readFileSync(join(desktop, "src-tauri/tauri.conf.json"), "utf8"),
).version;
const rustVersion = readFileSync(join(desktop, "src-tauri/Cargo.toml"), "utf8").match(
  /^version\s*=\s*"([^"]+)"/m,
)?.[1];
if (version !== tauriVersion || version !== rustVersion)
  throw new Error(
    "Desktop package.json, Cargo.toml, and tauri.conf.json must use one product version.",
  );
const args = new Set(process.argv.slice(2));
const signed = args.has("--signed");
const identity = process.env.AGENT_CANVAS_SIGNING_IDENTITY;
if (process.platform !== "darwin" || process.arch !== "arm64")
  throw new Error("Desktop builds require an Apple Silicon Mac.");
if (signed && !identity)
  throw new Error("Set AGENT_CANVAS_SIGNING_IDENTITY to a Developer ID Application identity.");
if (!args.has("--reuse-runtime")) {
  await run(["bun", "--no-env-file", "scripts/build-daemon.mjs"]);
  await run(["bun", "--no-env-file", "node_modules/vite/bin/vite.js", "build", "packages/control"]);
  rmSync(runtime, { recursive: true, force: true });
  mkdirSync(join(runtime, "bin"), { recursive: true });
  for (const name of [
    "agent-canvas-daemon",
    "agent-canvas",
    "agent-canvas-skills-host",
    "skills-manager-cli",
    "skills-manager-LICENSE",
    "libagent_canvas_keychain.dylib",
  ])
    cpSync(join(root, "dist", name), join(runtime, "bin", name));
  const rmux = process.env.AGENT_CANVAS_RMUX_BINARY || Bun.which("rmux");
  if (!rmux) throw new Error("Install rmux on the build machine or set AGENT_CANVAS_RMUX_BINARY.");
  cpSync(rmux, join(runtime, "bin/rmux"), { dereference: true });
  cpSync(join(root, "packages/control/dist"), join(runtime, "control"), { recursive: true });
}
// Ship the resources used by the pinned native renderer in the managed runtime.
const ghosttyRevision = readFileSync(
  join(root, "packages/control/src/components/terminal/ghostty/vendor/VERSION"),
  "utf8",
).trim();
const ghosttySource =
  process.env.GHOSTTY_SOURCE_DIR ||
  join(process.env.HOME, ".cache/agent-canvas", `ghostty-native-${ghosttyRevision.slice(0, 8)}`);
const ghosttyKit =
  process.env.AGENT_CANVAS_GHOSTTY_KIT || join(ghosttySource, "macos/GhosttyKit.xcframework");
if (!process.env.AGENT_CANVAS_GHOSTTY_KIT)
  await run(["bash", "scripts/build-ghostty-native.sh", "--ensure"]);
if (readFileSync(join(ghosttyKit, "agent-canvas-revision"), "utf8").trim() !== ghosttyRevision)
  throw new Error("GhosttyKit revision does not match the pinned terminal engine.");
const ghosttyResources = resolve(ghosttyKit, "../../zig-out/share/ghostty");
if (!existsSync(join(ghosttyResources, "themes")))
  throw new Error("Ghostty resources are missing.");
rmSync(join(runtime, "ghostty"), { recursive: true, force: true });
cpSync(ghosttyResources, join(runtime, "ghostty"), { recursive: true });
// No Homebrew runtime linkage is allowed in a distributable bundle.
for (const name of readdirSync(join(runtime, "bin"))) {
  const binary = join(runtime, "bin", name);
  chmodSync(binary, 0o755);
  for (const profile of ["debug", "release"]) {
    const cached = join(desktop, `src-tauri/target/${profile}/runtime/bin`, name);
    if (existsSync(cached)) chmodSync(cached, 0o755);
  }
  if (name.endsWith(".dylib"))
    await run(["install_name_tool", "-id", `@loader_path/${name}`, binary]);
  const libraries = await output(["otool", "-L", binary]);
  if (/\n\s+\/(opt|Users|usr\/local)\//.test(libraries))
    throw new Error(`${name} requires an unbundled library.`);
  const architectures = await output(["lipo", "-archs", binary]);
  if (!architectures.includes("arm64")) throw new Error(`${name} does not support Apple Silicon.`);
  if (signed)
    await sign(
      binary,
      name.endsWith(".dylib") ? undefined : join(desktop, "src-tauri/Runtime.entitlements"),
    );
}
await run(["xcodegen", "generate"], host);
await run(
  [
    "xcodebuild",
    "build",
    "-quiet",
    "-project",
    "AgentCanvasHost.xcodeproj",
    "-scheme",
    "AgentCanvasHost",
    "-configuration",
    "Release",
    "-derivedDataPath",
    ".build/desktop",
    "CODE_SIGNING_ALLOWED=NO",
    "ARCHS=arm64",
    "ONLY_ACTIVE_ARCH=YES",
    `MARKETING_VERSION=${version}`,
  ],
  host,
);
const helper = join(host, ".build/desktop/Build/Products/Release/Agent Canvas Host.app");
const sparkle = join(host, ".build/desktop/SourcePackages/artifacts/sparkle/Sparkle");
const framework = join(sparkle, "Sparkle.xcframework/macos-arm64_x86_64/Sparkle.framework");
const keyTool = join(sparkle, "bin/generate_keys");
let publicKey = process.env.SPARKLE_PUBLIC_ED_KEY;
if (signed && !publicKey)
  publicKey = (await output([keyTool, "--account", "com.simplyq.agentcanvas", "-p"])).trim();
if (signed && !/^[A-Za-z0-9+/]{43}=$/.test(publicKey ?? ""))
  throw new Error("A valid Sparkle public key is required. Run desktop:keys once.");
const contract = { protocol: 1, version, releaseId: `desktop-${version}`, files: {} };
writeFileSync(join(runtime, "control/desktop-runtime.json"), JSON.stringify(contract));
const gitSha = (await output(["git", "rev-parse", "HEAD"])).trim();
writeFileSync(
  join(runtime, "agent-canvas-daemon-release.json"),
  JSON.stringify({ id: contract.releaseId, version, gitSha, createdAt: new Date().toISOString() }),
);
const files = {};
function inventory(directory) {
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) inventory(path);
    else if (name !== "manifest.json")
      files[relative(runtime, path)] = createHash("sha256")
        .update(readFileSync(path))
        .digest("hex");
  }
}
inventory(runtime);
writeFileSync(join(runtime, "manifest.json"), JSON.stringify({ ...contract, files }, null, 2));
if (args.has("--runtime-only")) process.exit(0);
const config = { bundle: { targets: ["app"], macOS: { frameworks: [framework] } } };
const buildConfig = join(desktop, "build-config.json");
writeFileSync(buildConfig, JSON.stringify(config));
try {
  await run(
    [
      "node",
      join(root, "node_modules/@tauri-apps/cli/tauri.js"),
      "build",
      "--config",
      buildConfig,
      ...(args.has("--debug") ? ["--debug"] : []),
    ],
    desktop,
    { SPARKLE_FRAMEWORK_PATH: resolve(framework, "..") },
  );
} finally {
  rmSync(buildConfig, { force: true });
}
const profile = args.has("--debug") ? "debug" : "release";
const app = join(desktop, `src-tauri/target/${profile}/bundle/macos/Agent Canvas.app`);
const embedded = join(app, "Contents/Library/LoginItems/Agent Canvas Host.app");
mkdirSync(resolve(embedded, ".."), { recursive: true });
await run(["ditto", helper, embedded]);
// Sparkle is linked for the outer app only. The helper keeps the framework for ABI compatibility,
// but DesktopOwner disables its updater and delegates presentation/login ownership.
if (publicKey)
  await run([
    "/usr/libexec/PlistBuddy",
    "-c",
    `Add :SUPublicEDKey string ${publicKey}`,
    join(app, "Contents/Info.plist"),
  ]);
if (signed) {
  await signBundle(embedded);
  await signBundle(app);
} else await run(["codesign", "--force", "--deep", "--sign", "-", app]);
await run(["codesign", "--verify", "--deep", "--strict", app]);
console.log(`Desktop artifact: ${app}`);

async function run(command, cwd = root, extraEnv = {}) {
  const child = Bun.spawn(command, {
    cwd,
    env: { ...process.env, ...extraEnv },
    stdout: "inherit",
    stderr: "inherit",
  });
  if (await child.exited) throw new Error(`${command[0]} failed`);
}
async function output(command) {
  const child = Bun.spawn(command, { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exit) throw new Error(`${command[0]} failed: ${stderr}`);
  return stdout;
}
async function sign(path, entitlements) {
  await run([
    "codesign",
    "--force",
    "--timestamp",
    "--options",
    "runtime",
    "--sign",
    identity,
    ...(entitlements ? ["--entitlements", entitlements] : []),
    path,
  ]);
}
async function signBundle(bundle) {
  // Framework/XPC nested signatures are regenerated inside out; never use --deep to sign releases.
  const frameworks = join(bundle, "Contents/Frameworks");
  if (existsSync(frameworks)) {
    for (const name of readdirSync(frameworks)) {
      const path = join(frameworks, name);
      if (name === "Sparkle.framework") {
        const base = join(path, "Versions/B");
        for (const leaf of [
          "XPCServices/Downloader.xpc",
          "XPCServices/Installer.xpc",
          "Autoupdate",
          "Updater.app",
        ])
          if (existsSync(join(base, leaf))) await sign(join(base, leaf));
      }
      await sign(path);
    }
  }
  await sign(bundle, join(desktop, "src-tauri/Entitlements.plist"));
}
