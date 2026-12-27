import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { developmentEnvironment } from "./development-environment.ts";
import { desktopDevelopmentEnvironment } from "./desktop-development.ts";

const root = resolve(import.meta.dirname, "..");
const environment = desktopDevelopmentEnvironment(await developmentEnvironment(root));
if (process.platform === "darwin") {
  // Cargo runs from src-tauri. A relative path also works in checkouts with
  // spaces: Cargo's runner environment variable splits arguments on spaces.
  const runner = "../../../scripts/desktop-macos-runner.sh";
  environment.CARGO_TARGET_AARCH64_APPLE_DARWIN_RUNNER = runner;
  environment.CARGO_TARGET_X86_64_APPLE_DARWIN_RUNNER = runner;
}
console.log(
  `Desktop will connect to ${environment.AGENT_CANVAS_DESKTOP_DEV_ORIGIN}. Keep bun run dev running in another terminal.`,
);
const child = spawn("bun", ["run", "tauri", "dev", ...process.argv.slice(2)], {
  cwd: resolve(root, "packages/desktop"),
  env: environment,
  stdio: "inherit",
});
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => child.kill(signal));
child.once("error", (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
child.once("exit", (code, signal) => {
  process.exitCode = code ?? (signal === "SIGINT" ? 130 : 143);
});
