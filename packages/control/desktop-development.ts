import { readFileSync } from "node:fs";
import type { Plugin } from "vite";

/** Served only by Vite, never emitted into production assets. */
export function desktopDevelopment(daemonPort: number): Plugin {
  const version = JSON.parse(
    readFileSync(new URL("../desktop/package.json", import.meta.url), "utf8"),
  ).version as string;
  return {
    name: "agent-canvas-desktop-development",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url?.split("?")[0] !== "/__agent-canvas/desktop-dev.json") return next();
        const address = request.socket.remoteAddress;
        if (
          request.method !== "GET" ||
          !(address === "::1" || /^(?:::ffff:)?127\./.test(address ?? ""))
        ) {
          response.writeHead(403).end();
          return;
        }
        response.writeHead(200, {
          "content-type": "application/json",
          "cache-control": "no-store",
        });
        response.end(
          JSON.stringify({
            protocol: 1,
            mode: "development",
            version,
            daemonOrigin: `http://127.0.0.1:${daemonPort}`,
          }),
        );
      });
    },
  };
}
