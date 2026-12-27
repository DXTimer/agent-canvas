import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { build, createServer } from "vite";
import react from "@vitejs/plugin-react";

const root = resolve(import.meta.dirname, "..");
mkdirSync(resolve(root, "packages/desktop/runtime"), { recursive: true });
const config = {
  configFile: false,
  root: resolve(root, "packages/desktop/bootstrap"),
  plugins: [react()],
  build: { outDir: "../bootstrap-dist", emptyOutDir: true },
  server: { host: "127.0.0.1", port: 1420, strictPort: true, fs: { allow: [root] } },
};
if (process.argv.includes("--dev")) {
  const server = await createServer(config);
  await server.listen();
  server.printUrls();
} else await build(config);
