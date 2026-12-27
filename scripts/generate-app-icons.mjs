import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const source = resolve(root, "packages/desktop/icon.png");
const temporary = mkdtempSync(join(tmpdir(), "agent-canvas-icons-"));

try {
  execFileSync(
    process.execPath,
    [
      "--no-env-file",
      "run",
      "--cwd",
      "packages/desktop",
      "tauri",
      "icon",
      source,
      "--output",
      temporary,
    ],
    { cwd: root, stdio: "inherit" },
  );
  const outputs = [
    ["icon.png", "packages/desktop/src-tauri/icons/icon.png"],
    ["icon.icns", "packages/desktop/src-tauri/icons/icon.icns"],
    ["128x128@2x.png", "packages/control/src/assets/agent-canvas-logo.png"],
    ["32x32.png", "packages/control/src/assets/agent-canvas-favicon.png"],
  ];
  for (const [generated, destination] of outputs) {
    const target = resolve(root, destination);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(temporary, generated), target);
    console.log(`Updated ${destination}`);
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
