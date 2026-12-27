import React from "react";
import { createRoot } from "react-dom/client";
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import "@astryxdesign/theme-neutral/theme.css";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import type { ConversationContext } from "@agent-canvas/shared";
import { SourceControlPanel } from "./SourceControlPanel";

declare global {
  interface Window {
    sourceControlContexts: ConversationContext[];
  }
}
window.sourceControlContexts = [];
createRoot(document.getElementById("root")!).render(
  <Theme theme={neutralTheme} mode="light">
    <SourceControlPanel
      sessionId="browser-fixture"
      onInsertContext={(context) => window.sourceControlContexts.push(context)}
    />
  </Theme>,
);
