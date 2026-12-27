import { accessSync, constants } from "node:fs";
import { spawnSync } from "node:child_process";

function commandAvailable(command) {
  if (command.includes("/")) {
    try {
      accessSync(command, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  return spawnSync("which", [command], { stdio: "ignore" }).status === 0;
}

const requiredCommands = ["codex", "claude"];
const missing = requiredCommands.filter((command) => !commandAvailable(command));
if (missing.length > 0) {
  console.error(
    `Live provider acceptance requires real provider harnesses on PATH. Missing: ${missing.join(", ")}`,
  );
  process.exit(1);
}

const testFiles = [
  "packages/daemon/src/sessions/provider-runtime/codex-app-server/codex-app-server-provider.live.test.ts",
  "packages/daemon/src/sessions/provider-runtime/claude-sdk/claude-sdk-provider.live.test.ts",
  "packages/daemon/src/sessions/provider-runtime/claude-sdk/claude-sdk-lifecycle.live.test.ts",
  "packages/daemon/src/usage/claude-sdk-usage-reporting.live.test.ts",
];
const result = spawnSync("bun", ["test", ...testFiles], {
  stdio: "inherit",
  env: { ...process.env, AGENT_CANVAS_LIVE_PROVIDER_ACCEPTANCE: "1" },
});
if (result.error) throw result.error;
process.exit(result.status ?? 1);
