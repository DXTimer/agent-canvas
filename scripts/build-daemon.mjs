import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { buildSkillsManagerRuntime } from "./build-skills-manager.mjs";
import { writeCompiledDaemonEntry } from "./claude-sdk-compiled-entry.mjs";

const root = resolve(import.meta.dir, "..");
const dist = resolve(root, "dist");
mkdirSync(dist, { recursive: true });
buildSkillsManagerRuntime({ root, destination: dist });
const compiledDaemonEntry = writeCompiledDaemonEntry({
  root,
  directory: resolve(root, ".tmp/build-daemon"),
});

if (process.platform === "darwin") {
  await run([
    "clang",
    "-O2",
    "-dynamiclib",
    resolve(root, "native/macos-keychain-broker.c"),
    "-framework",
    "Security",
    "-framework",
    "CoreFoundation",
    "-o",
    resolve(dist, "libagent_canvas_keychain.dylib"),
  ]);
}

await run([
  "bun",
  "build",
  "--compile",
  "--target=bun",
  "--root",
  resolve(root, "packages/daemon/src"),
  "--outfile",
  resolve(dist, "agent-canvas-daemon"),
  compiledDaemonEntry,
  resolve(root, "packages/daemon/src/db/worker/db-worker.ts"),
]);

await run([
  "bun",
  "build",
  "--compile",
  "--target=bun",
  "--outfile",
  resolve(dist, "agent-canvas"),
  resolve(root, "packages/daemon/src/cli.ts"),
]);

async function run(command) {
  const child = Bun.spawn(command, { cwd: root, stdout: "inherit", stderr: "inherit" });
  const code = await child.exited;
  if (code !== 0) process.exit(code);
}
