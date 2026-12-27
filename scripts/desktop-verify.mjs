import { resolve } from "node:path";
const root = resolve(import.meta.dir, "..");
const checks = [
  ["bun", "--no-env-file", "run", "typecheck"],
  ["bun", "--no-env-file", "run", "lint"],
  [
    "bun",
    "--no-env-file",
    "test",
    "./scripts/desktop-appcast.test.mjs",
    "./scripts/desktop-acceptance-policy.test.mjs",
    "./scripts/desktop-development.test.ts",
    "./scripts/desktop-macos-bundle.test.ts",
    "./scripts/development-environment.test.ts",
    "./scripts/development-processes.test.ts",
  ],
  {
    directory: "packages/daemon",
    command: [
      "bun",
      "--no-env-file",
      "test",
      "./src/control-assets.test.ts",
      "./src/auth/human-control-http-routes.test.ts",
      "./src/db/migrations.test.ts",
      "./src/db/workflow-primitives-upgrade.test.ts",
      "./src/sessions/stopped-conversation-guard.test.ts",
      "./src/sessions/session-stop-fence.test.ts",
      "./src/sessions/stop-actions.test.ts",
      "./src/sessions/resume-actions.test.ts",
      "./src/system/http-routes.test.ts",
    ],
  },
  {
    directory: "packages/control",
    command: [
      "bun",
      "--no-env-file",
      "test",
      "./desktop-development.test.ts",
      "./src/browser-origin.test.ts",
      "./src/platform.dialogs.test.ts",
      "./src/fleet-control/TouchIdBrowserHandoff.test.tsx",
      "./src/fleet-control/session-actions.restart.test.ts",
      "./src/fleet-control/session-controller-methods.cleanup-workspace.test.ts",
      "./src/fleet-control/session-controller-methods.cleanup-confirmation.test.ts",
      "./src/fleet-control/session-compose-controller-methods.test.ts",
      "./src/data/session-timeline-lifecycle.test.ts",
      "./src/fleet-control/selected-session-detail-model.timeline.test.ts",
      "./src/speech",
      "./src/file-preview/resource-download.test.ts",
      "./src/file-preview/renderers.test.tsx",
      "./src/fleet-control/workspace-state.test.ts",
      "./src/fleet-control/SessionsView.test.tsx",
      "./src/fleet-control/FleetView.test.tsx",
      "./src/fleet-control/right-panel-store.test.ts",
      "./src/fleet-control/LibraryView.test.tsx",
      "./src/fleet-control/SourceBrowserView.test.tsx",
      "./src/fleet-control/CanvasWorkspaceView.test.tsx",
      "./src/fleet-control/canvas-controller-actions.test.ts",
      "./src/fleet-control/WorkflowAttentionPanel.test.tsx",
      "./src/fleet-control/InsightsView.render.test.tsx",
      "./src/fleet-control/WorkflowsView.authored-boundary.test.ts",
    ],
  },
  ["bun", "--no-env-file", "scripts/desktop-bootstrap.mjs"],
  ["cargo", "test", "--manifest-path", "packages/desktop/src-tauri/Cargo.toml"],
  ["bun", "--no-env-file", "run", "build:control"],
  ["make", "-C", "macos/AgentCanvasHost", "verify"],
];
for (const check of checks) {
  const command = Array.isArray(check) ? check : check.command;
  const cwd = Array.isArray(check) ? root : resolve(root, check.directory);
  const process = Bun.spawn(command, { cwd, stdout: "inherit", stderr: "inherit" });
  if (await process.exited) throw new Error(`Check failed: ${command.join(" ")}`);
}
console.log(
  "Code/build checks passed. This does not establish live harness, installation, migration or Sparkle update acceptance; record those separately.",
);
