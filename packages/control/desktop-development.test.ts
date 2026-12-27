import { expect, test } from "bun:test";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "vite";
import { desktopDevelopment } from "./desktop-development";
import { readFileSync } from "node:fs";

test("Vite exposes a development-only contract and proxies the same daemon health", async () => {
  const daemon = createHttpServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({ ok: true, hostId: "test-contract-host", dataDir: "/contract-test" }),
    );
  });
  await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
  const address = daemon.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP listener");
  const vite = await createServer({
    configFile: false,
    plugins: [desktopDevelopment(address.port)],
    server: {
      host: "127.0.0.1",
      port: 0,
      proxy: { "/health": `http://127.0.0.1:${address.port}` },
    },
    logLevel: "silent",
  });
  try {
    await vite.listen();
    const listener = vite.httpServer?.address();
    if (!listener || typeof listener === "string") throw new Error("Expected Vite TCP listener");
    const origin = `http://127.0.0.1:${listener.port}`;
    const result = await fetch(`${origin}/__agent-canvas/desktop-dev.json`);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(await result.json()).toEqual({
      protocol: 1,
      mode: "development",
      version: JSON.parse(readFileSync(new URL("../desktop/package.json", import.meta.url), "utf8"))
        .version,
      daemonOrigin: `http://127.0.0.1:${address.port}`,
    });
    expect(await (await fetch(`${origin}/health`)).json()).toEqual({
      ok: true,
      hostId: "test-contract-host",
      dataDir: "/contract-test",
    });
    expect(
      (await fetch(`${origin}/__agent-canvas/desktop-dev.json`, { method: "POST" })).status,
    ).toBe(403);
    expect(desktopDevelopment(address.port).apply).toBe("serve");
  } finally {
    await vite.close();
    await new Promise<void>((resolve) => daemon.close(() => resolve()));
  }
});
