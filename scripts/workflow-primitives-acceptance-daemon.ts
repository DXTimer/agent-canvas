/** Isolated data directory with the ordinary production daemon composition. */
import { readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { WORKFLOW_PRIMITIVES_PUBLIC_ACTIVATION_SUPPORTED } from "@agent-canvas/shared";

if (!process.argv.includes("--live")) throw new Error("Explicit --live acceptance is required.");
const dataDir = resolve(process.env.AGENT_CANVAS_DATA_DIR ?? "");
if (!dataDir.startsWith(resolve(tmpdir()) + "/workflow-github-acceptance-"))
  throw new Error("Acceptance requires its own temporary data directory.");
const marker = JSON.parse(await readFile(join(dataDir, "acceptance.json"), "utf8"));
if (!marker.repository || marker.kind !== "workflow-github-acceptance")
  throw new Error("Acceptance directory marker is missing.");
if (!WORKFLOW_PRIMITIVES_PUBLIC_ACTIVATION_SUPPORTED)
  throw new Error("Workflow v5 production activation is disabled.");
await import("../packages/daemon/src/index");
