import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
const root = resolve(import.meta.dirname, "../..");
const upstream = join(root, "third_party/skills-manager");
if (!existsSync(join(upstream, "node_modules/typescript"))) {
  const installed = spawnSync("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: upstream,
    stdio: "inherit",
  });
  if (installed.status !== 0) throw new Error("Install upstream UI dependencies failed.");
}
const aliases = [
  "@tauri-apps/api/core",
  "@tauri-apps/api/event",
  "@tauri-apps/api/window",
  "@tauri-apps/api/app",
  "@tauri-apps/plugin-dialog",
  "@tauri-apps/plugin-opener",
  "@tauri-apps/plugin-shell",
  "@tauri-apps/plugin-clipboard-manager",
  "@tauri-apps/plugin-updater",
];
const paths = Object.fromEntries(
  aliases.map((name) => [name, [join(import.meta.dirname, "transport.ts")]]),
);
paths["react-router-dom"] = [join(import.meta.dirname, "router.tsx")];
const temporary = join(root, ".tmp/skills-manager");
mkdirSync(temporary, { recursive: true });
const config = join(temporary, "tsconfig.json");
writeFileSync(
  config,
  JSON.stringify(
    {
      extends: join(upstream, "tsconfig.app.json"),
      compilerOptions: { paths },
      include: [
        join(upstream, "src"),
        join(import.meta.dirname, "transport.ts"),
        join(import.meta.dirname, "router.tsx"),
      ],
    },
    null,
    2,
  ),
);
const require = createRequire(join(upstream, "package.json"));
const result = spawnSync(
  process.execPath,
  [require.resolve("typescript/bin/tsc"), "--project", config],
  { cwd: root, stdio: "inherit" },
);
if (result.status !== 0) throw new Error("Upstream UI and host adapter types are incompatible.");
