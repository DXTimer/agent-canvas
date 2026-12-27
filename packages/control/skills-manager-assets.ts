import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import type { Plugin } from "vite";
/** The upstream build is isolated from Agent Canvas styling and routing. */
export function skillsManagerAssets(): Plugin {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const build = () => {
    const result = spawnSync(process.execPath, ["packages/skills-manager-adapter/build-ui.mjs"], {
      cwd: root,
      stdio: "inherit",
    });
    if (result.status !== 0) throw new Error("Skills Manager UI build failed.");
  };
  return {
    name: "skills-manager-assets",
    configureServer(server) {
      build();
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? "").split("?")[0];
        if (!pathname.startsWith("/skills-manager/")) return next();
        const directory = resolve(root, "packages/control/dist/skills-manager");
        const path = resolve(
          directory,
          extname(pathname) ? pathname.slice("/skills-manager/".length) : "index.html",
        );
        if (!path.startsWith(directory + "/") || !existsSync(path) || !statSync(path).isFile()) {
          res.statusCode = 404;
          res.end("Skills Manager asset unavailable");
          return;
        }
        const types: Record<string, string> = {
          ".html": "text/html",
          ".js": "text/javascript",
          ".css": "text/css",
          ".svg": "image/svg+xml",
          ".png": "image/png",
        };
        res.setHeader("content-type", types[extname(path)] ?? "application/octet-stream");
        res.end(readFileSync(path));
      });
    },
    closeBundle() {
      build();
    },
  };
}
