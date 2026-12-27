import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import "@astryxdesign/theme-neutral/theme.css";

import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { createRoot } from "react-dom/client";
import { applyAppAppearanceToDocument, readAppAppearance, useAppAppearance } from "./appearance";
import { canonicalWebAuthnControlUrl } from "./browser-origin";
import { platform } from "./platform";
import { FleetControl } from "./fleet-control";
import { DesktopActivity } from "./DesktopActivity";
import { WorkspaceErrorBoundary } from "./WorkspaceErrorBoundary";
import { installReactPerformanceCleanup } from "./perf/react-performance-cleanup";
import { BrowserEntry } from "./deployment/BrowserEntry";
import "./styles.css";

if (import.meta.env.DEV) {
  const stopPerformanceCleanup = installReactPerformanceCleanup();
  import.meta.hot?.dispose(stopPerformanceCleanup);
}

const canonicalUrl = canonicalWebAuthnControlUrl(window.location.href);

function ThemedFleetControl() {
  const [appearance] = useAppAppearance();
  return (
    <Theme theme={neutralTheme} mode={appearance}>
      <BrowserEntry standalone={<FleetControl restoreWorkspaceRoute />} />
    </Theme>
  );
}

if (canonicalUrl) {
  window.location.replace(canonicalUrl);
} else {
  applyAppAppearanceToDocument(readAppAppearance());
  platform.installExternalLinkHandler();
  const rootElement = document.getElementById("root")!;
  const root =
    (rootElement as HTMLElement & { __agentCanvasRoot?: ReturnType<typeof createRoot> })
      .__agentCanvasRoot ?? createRoot(rootElement);
  (
    rootElement as HTMLElement & { __agentCanvasRoot?: ReturnType<typeof createRoot> }
  ).__agentCanvasRoot = root;
  root.render(
    <WorkspaceErrorBoundary>
      <DesktopActivity>
        <ThemedFleetControl />
      </DesktopActivity>
    </WorkspaceErrorBoundary>,
  );
}
