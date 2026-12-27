import { spawnSync } from "node:child_process";

const files = process.argv.slice(2).filter(Boolean);

if (files.length === 0) {
  process.exit(0);
}

const result = spawnSync("bunx", ["eslint", "--fix", "--no-warn-ignored", ...files], {
  stdio: "inherit",
  shell: process.platform === "win32",
});

if (result.status !== 0 || result.error) {
  console.warn(
    "\nESLint reported the issues above. The pre-commit hook is non-blocking, so the commit will continue.",
  );
}

process.exit(0);
