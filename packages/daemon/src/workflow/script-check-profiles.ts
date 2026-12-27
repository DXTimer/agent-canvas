import type { WorkflowScriptEnvironment } from "@agent-canvas/shared";

/** Curated immutable check images. Pulled lazily when a check is explicitly authored. */
const nodeImage = "node@sha256:48e4b67d85f87bd551df43704e24d252f56cc5f8e9718841aace50f19948f0f9";
export const WORKFLOW_BUILTIN_CHECK_PROFILES: readonly WorkflowScriptEnvironment[] = [
  {
    runtime: "bun",
    executable: "bun",
    image: "oven/bun@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4",
  },
  { runtime: "node", executable: "node", image: nodeImage },
  {
    runtime: "python3",
    executable: "python3",
    image: "python@sha256:83ff1d245a3d57d04152252d3ef9cb361494d0b3395abd65a5ebe91c401c8e83",
  },
  { runtime: "bash", executable: "/bin/bash", image: nodeImage },
  { runtime: "sh", executable: "/bin/sh", image: nodeImage },
].map((profile) => ({
  id: `workflow-check-${profile.runtime}`,
  version: 1,
  runtime: profile.runtime as WorkflowScriptEnvironment["runtime"],
  execution: {
    kind: "container",
    engine: "docker",
    executable: profile.executable,
    image: profile.image,
  },
  dependencies: { kind: "none" },
  network: "deny",
  timeoutMs: 30_000,
  maxOutputBytes: 1024 * 1024,
}));
