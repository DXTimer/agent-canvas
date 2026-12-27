import { expect, test } from "bun:test";

test("uses one custom daemon port for the proxy and protected human-control client", async () => {
  const previous = process.env.AGENT_CANVAS_DAEMON_PORT;
  process.env.AGENT_CANVAS_DAEMON_PORT = "4199";
  try {
    const { default: config } = (await import(`./vite.config.ts?daemon-port=${Date.now()}`)) as {
      default: {
        define?: Record<string, string>;
        server?: { proxy?: Record<string, string | { target?: string }> };
      };
    };
    expect(config.server?.proxy?.["/api"]).toBe("http://127.0.0.1:4199");
    expect(config.define?.["import.meta.env.VITE_AGENT_CANVAS_DAEMON_PORT"]).toBe('"4199"');
  } finally {
    if (previous === undefined) delete process.env.AGENT_CANVAS_DAEMON_PORT;
    else process.env.AGENT_CANVAS_DAEMON_PORT = previous;
  }
});

test("keeps optional content renderers out of the generic vendor chunk", async () => {
  const { default: config } = (await import(`./vite.config.ts?preview-chunks=${Date.now()}`)) as {
    default: {
      build?: {
        rolldownOptions?: {
          output?: { manualChunks?: (id: string) => string | undefined };
        };
      };
    };
  };
  const manualChunks = config.build?.rolldownOptions?.output?.manualChunks;
  expect(manualChunks).toBeFunction();
  expect(manualChunks?.("/workspace/node_modules/pdfjs-dist/build/pdf.mjs")).toBeUndefined();
  expect(manualChunks?.("/workspace/node_modules/shiki/dist/core.mjs")).toBeUndefined();
  expect(manualChunks?.("/workspace/node_modules/@shikijs/langs/typescript.mjs")).toBeUndefined();
  expect(
    manualChunks?.("/workspace/node_modules/wavesurfer.js/dist/wavesurfer.esm.js"),
  ).toBeUndefined();
  expect(
    manualChunks?.("/workspace/node_modules/@tanstack/react-virtual/dist/esm/index.js"),
  ).toBeUndefined();
  expect(manualChunks?.("/workspace/node_modules/kokoro-js/dist/kokoro.web.js")).toBeUndefined();
  expect(
    manualChunks?.("/workspace/node_modules/@huggingface/transformers/dist/transformers.web.js"),
  ).toBeUndefined();
  expect(
    manualChunks?.("/workspace/node_modules/onnxruntime-web/dist/ort.webgpu.bundle.min.mjs"),
  ).toBeUndefined();
  expect(manualChunks?.("/workspace/node_modules/phonemizer/dist/index.js")).toBeUndefined();
  expect(manualChunks?.("/workspace/node_modules/example/index.js")).toBe("vendor");
});

test("resolves shared imports from the live workspace source", async () => {
  const { default: config } = (await import(`./vite.config.ts?shared-source=${Date.now()}`)) as {
    default: {
      resolve?: { alias?: Array<{ find: string; replacement: string }> };
    };
  };
  const aliases = config.resolve?.alias ?? [];
  expect(aliases.find((alias) => alias.find === "@agent-canvas/shared")?.replacement).toEndWith(
    "/packages/shared/src/index.ts",
  );
  expect(
    aliases.find((alias) => alias.find === "@agent-canvas/shared/image-edit")?.replacement,
  ).toEndWith("/packages/shared/src/image-edit.ts");
  expect(
    aliases.find((alias) => alias.find === "@agent-canvas/shared/api-routes")?.replacement,
  ).toEndWith("/packages/shared/src/api-routes.ts");
  // The bare "@agent-canvas/shared" alias is a prefix match, so every subpath
  // export needs its own entry ahead of it or it resolves to index.ts/<subpath>.
  const bare = aliases.findIndex((alias) => alias.find === "@agent-canvas/shared");
  for (const [index, alias] of aliases.entries()) {
    if (alias.find.startsWith("@agent-canvas/shared/")) expect(index).toBeLessThan(bare);
  }
});
