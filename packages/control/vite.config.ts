import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { skillsManagerAssets } from "./skills-manager-assets";
import { speechRuntimeAssets } from "./speech-runtime-assets";
import { desktopDevelopment } from "./desktop-development";
import { developmentPorts } from "../../scripts/development-ports";

const { daemon: daemonPort, control: controlPort } = developmentPorts(process.env);
const daemonHttpTarget = `http://127.0.0.1:${daemonPort}`;
const daemonWsTarget = `ws://127.0.0.1:${daemonPort}`;
const sharedSourceRoot = fileURLToPath(new URL("../shared/src", import.meta.url));

export default defineConfig({
  plugins: [skillsManagerAssets(), react(), speechRuntimeAssets(), desktopDevelopment(daemonPort)],
  // Protected human-control requests intentionally bypass the development
  // proxy, so expose the same daemon port that the proxy and WebSocket use.
  // Keeping one source prevents Touch ID from targeting a different daemon
  // when an isolated or secondary instance runs off the default port.
  define: {
    "import.meta.env.VITE_AGENT_CANVAS_DAEMON_PORT": JSON.stringify(String(daemonPort)),
  },
  // Keep the source-backed workspace package out of Vite's persistent dependency
  // cache so newly exported runtime values are available without clearing .vite.
  optimizeDeps: {
    exclude: ["@agent-canvas/shared"],
  },
  // Resolve the workspace package directly. A nested node_modules copy can be
  // stale after shared contracts change and otherwise crash the app at import
  // time with missing named exports.
  resolve: {
    alias: [
      {
        find: "@agent-canvas/shared/automation-schedule",
        replacement: `${sharedSourceRoot}/automation-schedule.ts`,
      },
      {
        find: "@agent-canvas/shared/api-routes",
        replacement: `${sharedSourceRoot}/api-routes.ts`,
      },
      {
        find: "@agent-canvas/shared/image-edit",
        replacement: `${sharedSourceRoot}/image-edit.ts`,
      },
      {
        find: "@agent-canvas/shared/sessions",
        replacement: `${sharedSourceRoot}/sessions.ts`,
      },
      {
        find: "@agent-canvas/shared",
        replacement: `${sharedSourceRoot}/index.ts`,
      },
    ],
  },
  build: {
    rolldownOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("/node_modules/")) return undefined;
          // Leave dynamically imported preview libraries to Rolldown's
          // automatic chunker. A manual vendor chunk can become a startup
          // dependency through shared-module cycles.
          if (
            id.includes("/node_modules/pdfjs-dist/") ||
            id.includes("/node_modules/shiki/") ||
            id.includes("/node_modules/@shikijs/") ||
            id.includes("/node_modules/wavesurfer.js/") ||
            id.includes("/node_modules/@tanstack/react-virtual/") ||
            id.includes("/node_modules/@tanstack/virtual-core/") ||
            // Kokoro and its Transformers.js/ONNX runtime are megabytes and are
            // dynamically imported only when the Kokoro speech engine is
            // selected. The catch-all "vendor" chunk below is a startup
            // dependency, so naming them there would make every visit download
            // a TTS runtime it will almost certainly never use.
            id.includes("/node_modules/@ricky0123/") ||
            id.includes("/node_modules/kokoro-js/") ||
            id.includes("/node_modules/@huggingface/") ||
            id.includes("/node_modules/onnxruntime-web/") ||
            id.includes("/node_modules/onnxruntime-common/") ||
            id.includes("/node_modules/phonemizer/")
          ) {
            return undefined;
          }
          if (id.includes("/node_modules/tldraw/") || id.includes("/node_modules/@tldraw/"))
            return "vendor-tldraw";
          if (id.includes("/node_modules/react/") || id.includes("/node_modules/react-dom/"))
            return "vendor-react";
          if (id.includes("/node_modules/lucide-react/")) return "vendor-icons";
          return "vendor";
        },
      },
    },
  },
  server: {
    port: controlPort,
    strictPort: true,
    proxy: {
      "/api": daemonHttpTarget,
      "/health": daemonHttpTarget,
      "/ws": {
        target: daemonWsTarget,
        ws: true,
      },
    },
  },
});
