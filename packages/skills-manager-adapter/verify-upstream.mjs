import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve, join } from "node:path";
import { execFileSync } from "node:child_process";
const root = resolve(import.meta.dirname, "../..");
const manifest = JSON.parse(readFileSync(join(import.meta.dirname, "upstream.json"), "utf8"));
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const expected = git("rev-parse", `${manifest.commit}^{tree}`);
assert.equal(
  git("rev-parse", `HEAD:${manifest.prefix}`),
  expected,
  "Subtree commit and recorded upstream revision differ.",
);
assert.equal(
  git("diff", "--name-only", "HEAD", "--", manifest.prefix),
  "",
  "Do not patch vendored source; put compatibility work in the adapter.",
);
const ui = join(root, manifest.prefix, "src");
const api = readFileSync(join(ui, "lib/tauri.ts"), "utf8");
const commands = [
  ...new Set(
    [...api.matchAll(/\binvoke(?:<[^;]*?>)?\(\s*"([A-Za-z_][A-Za-z0-9_:.-]*)"/g)].map((m) => m[1]),
  ),
].sort();
assert.deepEqual(
  commands,
  [...manifest.commands].sort(),
  "Upstream API changed. Review new commands and their host permissions before updating the manifest.",
);
const supported = new Set([
  "@tauri-apps/api/core",
  "@tauri-apps/api/event",
  "@tauri-apps/api/window",
  "@tauri-apps/api/app",
  "@tauri-apps/plugin-dialog",
  "@tauri-apps/plugin-opener",
  "@tauri-apps/plugin-shell",
  "@tauri-apps/plugin-clipboard-manager",
  "@tauri-apps/plugin-updater",
]);
function walk(path) {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const file = join(path, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (/\.[tj]sx?$/.test(file)) {
      const code = readFileSync(file, "utf8");
      for (const match of code.matchAll(/["'](@tauri-apps\/[^"']+)["']/g))
        assert(supported.has(match[1]), `Add a selected-host adapter for ${match[1]}`);
    }
  }
}
walk(ui);
assert.equal(
  JSON.parse(readFileSync(join(root, manifest.prefix, "package.json"), "utf8")).version,
  manifest.version,
);
console.log(
  `Skills Manager ${manifest.version}: untouched subtree, ${commands.length} frontend commands, native imports covered.`,
);
