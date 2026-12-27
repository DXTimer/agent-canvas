import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, request as httpRequest, type Server } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveControlAsset } from "./control-assets";

const root = mkdtempSync(join(tmpdir(), "agent-canvas-assets-"));
let server: Server;
let port: number;
beforeAll(async () => {
  mkdirSync(join(root, "control/assets"), { recursive: true });
  writeFileSync(join(root, "control/index.html"), "<main>Workspace</main>");
  writeFileSync(join(root, "control/assets/app.js"), "export default 'workspace';");
  writeFileSync(join(root, "private.json"), '{"private":true}');
  symlinkSync(join(root, "private.json"), join(root, "control/leak.json"));
  server = createServer((request, response) => {
    void serveControlAsset(request, response, join(root, "control"))
      .then((handled) => {
        if (!handled) {
          response.writeHead(404, { "content-type": "application/json" });
          response.end('{"error":"Not found"}');
        }
      })
      .catch(() => {
        response.destroy();
      });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});
function request(path: string, method = "GET") {
  return new Promise<{ status: number; body: string; headers: Record<string, unknown> }>(
    (resolve, reject) => {
      const outgoing = httpRequest({ hostname: "127.0.0.1", port, path, method }, (response) => {
        let body = "";
        response.on("data", (chunk) => {
          body += chunk;
        });
        response.on("end", () =>
          resolve({ status: response.statusCode!, body, headers: response.headers }),
        );
      });
      outgoing.on("error", reject);
      outgoing.end();
    },
  );
}
describe("packaged control assets", () => {
  test("serves the workspace with query routes and noncached HTML", async () => {
    const result = await request("/?view=canvas&canvas=example");
    expect(result.status).toBe(200);
    expect(result.body).toBe("<main>Workspace</main>");
    expect(result.headers["cache-control"]).toBe("no-cache");
  });
  test("serves immutable assets and honors HEAD", async () => {
    const result = await request("/assets/app.js", "HEAD");
    expect(result.status).toBe(200);
    expect(result.body).toBe("");
    expect(result.headers["content-type"]).toContain("javascript");
    expect(result.headers["cache-control"]).toContain("immutable");
  });
  for (const path of [
    "/api/missing",
    "/health/missing",
    "/ws/missing",
    "/mcp/missing",
    "/missing.js",
    "/../private.json",
    "/%2e%2e/private.json",
    "/assets/%2e%2e/%2e%2e/private.json",
    "/leak.json",
    "/.env",
    "/assets%5capp.js",
    "/%00",
    "/%xx",
  ]) {
    test(`never serves HTML or private files for ${path}`, async () => {
      const result = await request(path);
      expect(result.status).toBe(404);
      expect(result.headers["content-type"]).toBe("application/json");
    });
  }
  test("does not consume POST requests", async () => {
    expect((await request("/", "POST")).status).toBe(404);
  });
});
