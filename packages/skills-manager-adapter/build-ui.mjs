import { existsSync, copyFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const upstream = resolve(here, "../../third_party/skills-manager");
if (!existsSync(resolve(upstream, "node_modules/vite"))) {
  const install = spawnSync("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: upstream,
    stdio: "inherit",
  });
  if (install.status !== 0) throw new Error("Install upstream UI dependencies failed.");
}
const require = createRequire(resolve(upstream, "package.json"));
const { build } = await import(pathToFileURL(require.resolve("vite")));
const { default: react } = await import(pathToFileURL(require.resolve("@vitejs/plugin-react")));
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
].map((find) => ({ find, replacement: resolve(here, "transport.ts") }));
aliases.push({ find: "react-router-dom", replacement: resolve(here, "router.tsx") });
const { default: tailwind } = await import(pathToFileURL(resolve(upstream, "tailwind.config.js")));
await build({
  root: upstream,
  configFile: false,
  css: {
    postcss: {
      plugins: [
        require("tailwindcss")({
          ...tailwind,
          content: [resolve(upstream, "index.html"), resolve(upstream, "src/**/*.{js,ts,jsx,tsx}")],
        }),
        require("autoprefixer")(),
      ],
    },
  },
  base: "/skills-manager/",
  plugins: [
    react(),
    {
      name: "agent-canvas-upstream-asset-base",
      enforce: "pre",
      transform(code, id) {
        if (!id.startsWith(resolve(upstream, "src"))) return;
        return code
          .replaceAll("/icons/", "/skills-manager/icons/")
          .replaceAll("/agent-icons/", "/skills-manager/agent-icons/");
      },
    },
  ],
  resolve: { alias: aliases },
  build: { outDir: resolve(here, "../control/dist/skills-manager"), emptyOutDir: true },
});

copyFileSync(resolve(upstream, "LICENSE"), resolve(here, "../control/dist/skills-manager/LICENSE"));
